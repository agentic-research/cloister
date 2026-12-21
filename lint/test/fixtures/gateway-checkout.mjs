// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A checkout holding the least of the gateway that a rail reading its program
// (lint/lib/gateway-program.mjs) needs, beside the files a test tries: a
// tsconfig.json; the environment's two interfaces, its one reader by a
// computed name and the types a binding's name is written as
// (src/core-env.ts, src/types.ts); the declaration's type
// (src/manifest/types.ts); the structured logger (src/obs/log.ts); and the
// platform's console, which the gateway's program takes from
// @cloudflare/workers-types. Each file is tracked, since a rail lists the
// scripts it reads by git.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { withoutRepositoryVariables } from "../../../cli/lib/git-env.mjs";

const TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    lib: ["ES2022"],
    module: "ES2022",
    moduleResolution: "Bundler",
    types: [],
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true,
  },
  include: ["src/**/*.ts", "vault/src/**/*.ts"],
};

/** The files every checkout holds, with `env` the bindings the environment declares, each a text. */
function baseFiles(env) {
  return {
    "tsconfig.json": `${JSON.stringify(TSCONFIG, null, 2)}\n`,
    "src/platform.d.ts": [
      "interface Console {",
      "  log(...data: unknown[]): void;",
      "  info(...data: unknown[]): void;",
      "  warn(...data: unknown[]): void;",
      "  error(...data: unknown[]): void;",
      "  debug(...data: unknown[]): void;",
      "}",
      "declare const console: Console;",
      "",
    ].join("\n"),
    "src/core-env.ts": [
      'export type BindingKind = "text" | "namespace" | "service";',
      'export type DeploymentPath = "cloudflare" | "workerd";',
      "export type BindingName<K extends BindingKind = BindingKind, P extends DeploymentPath = DeploymentPath> = string;",
      "export type ConfiguredName = string;",
      "export interface CoreEnv {",
      ...env.map((name) => `  ${name}?: string;`),
      "}",
      "export function bindingNamed(env: CoreEnv, name: BindingName | undefined): unknown {",
      '  return name === undefined || name === "" ? undefined : (env as unknown as Readonly<Record<string, unknown>>)[name];',
      "}",
      "",
    ].join("\n"),
    "src/types.ts": ['import type { CoreEnv } from "./core-env.ts";', "export interface Env extends CoreEnv {}", ""].join("\n"),
    "src/manifest/types.ts": [
      'import type { BindingName } from "../core-env.ts";',
      "export interface GatewayActor {",
      '  pubkeyBinding?: BindingName<"text", "workerd"> | "";',
      "}",
      "export interface Gateway {",
      "  actor?: GatewayActor;",
      "}",
      "",
    ].join("\n"),
    "src/obs/log.ts": [
      'export type LogLevel = "info" | "warn" | "error";',
      "export interface LogEvent {",
      "  target: string;",
      "  op: string;",
      "  outcome: string;",
      "}",
      "export function logEvent(level: LogLevel, event: LogEvent): void {",
      "  void level;",
      "  void event;",
      "}",
      "",
    ].join("\n"),
  };
}

/**
 * Writes a checkout of the base files and `files` (each path, relative to the
 * checkout, to its text) into a directory of its own, tracks every file, and
 * has `after` remove it.
 *
 * @param {(fn: () => void) => void} after the test's hook that runs once it ends
 * @param {{ env?: string[], files: Record<string, string> }} options
 * @returns {string} the checkout
 */
export function gatewayCheckout(after, { env = [], files }) {
  const root = mkdtempSync(join(tmpdir(), "gateway-checkout-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries({ ...baseFiles(env), ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const gitEnv = withoutRepositoryVariables();
  for (const args of [["init", "-q"], ["add", "-A"]]) {
    const run = spawnSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8", timeout: 30_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")} in ${root}: ${run.error?.message ?? run.stderr}`);
  }
  return root;
}

/** `lines` as a file's text: one line each, numbered from 1 as a rail reports them. */
export const lines = (...each) => `${each.join("\n")}\n`;
