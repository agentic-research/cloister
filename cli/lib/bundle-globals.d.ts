// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Set to `true` by the bundler's `define` when cloister code is built into one
// file (gen/bundle.mjs), and absent otherwise. Read where the one-file build
// differs from a checkout: cli/lib/started-as-script.mjs, the commands it
// refuses (cli/index.mjs, cli/help.mjs, cli/surface.mjs), and
// cli/lib/cluster/emit-gateway.mjs, which loads the gateway's source.
declare var __CLOISTER_BUNDLE__: true | undefined;
