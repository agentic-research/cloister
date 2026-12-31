// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The type of `declarationDrift`, for code type-checked under strict JSDoc
// (cli/lib/harness/tsconfig.json). TypeScript reads this file in place of
// generate.mjs, whose JavaScript that check does not hold, nor what it
// imports.

export function declarationDrift(root: string): Promise<string | null>;
