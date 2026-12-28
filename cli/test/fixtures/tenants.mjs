// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What gives a `perTenant` bundle a tenant (ADR-0075 §12, ADR-0078 §6), as
// cluster.toml has it: a `tenantDispatch` row whose binding is the name of an
// env row bound to a connection to the bundle.

/** The port a tenant's requests reach the bundle at, among the bundle's own tables. */
export const TENANT_PORT = `
[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"
`;

/** A bundle that reaches `bundle` at that port, over a connection its env row T_ALICE is bound to. */
export const dispatcherTo = (bundle) => `
[[bundles]]
name = "dispatcher"
kind = "external"
tier = "cluster"

[bundles.external]
image = "dispatcher:1"

[[bundles.external.env]]
name = "T_ALICE"
connection = "alice"

[[connections]]
from = "dispatcher"
name = "alice"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "${bundle}"
port = "http"
`;

/** A route whose one tenant, alice, is dispatched through `binding`. */
export const tenantRoute = (binding = "T_ALICE") => `
[[routes]]
path = "/"
kind = "tenantDispatch"

[[routes.tenantDispatch.tenants]]
name = "alice"
mode = "sni"
matchValue = "alice.example"
binding = "${binding}"
`;

/** Both: `bundle` has the tenant alice. */
export const withTenant = (bundle) => `${dispatcherTo(bundle)}${tenantRoute()}`;
