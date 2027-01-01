// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a workerd reads the certificates it trusts (ADR-0013, amended
// 2026-12-20 and 2027-01-01). The gateway's `internet` service checks a
// server's certificate against them (Inv 22), and so does the one Miniflare
// defines for the workerd each `wrangler dev` starts, with the same
// `tlsOptions`.

/**
 * The variables of workerd's environment by which a place says where its
 * certificates are, the ones `trustBrowserCas` trusts: a file of them, and a
 * directory, each of whose files is read. workerd reads what they name and
 * nothing else, once, as it starts. Given neither, it looks where systems keep
 * them, and it does not start where it finds none. The schema says none of
 * this, so lint/test/workerd-outbound-tls.test.mjs watches workerd read each.
 *
 * The image names its file by the first (apko.yaml), and `task serve:local`
 * (dev/serve-local.mjs) and each `wrangler dev` a run starts
 * (`wranglerEnvironment`, cli/lib/harness/environment.mjs) are given both from
 * the shell (`trustedCertificateVariables`).
 */
export const CERTIFICATE_VARIABLES = Object.freeze({ file: "SSL_CERT_FILE", directory: "SSL_CERT_DIR" });

/**
 * The variables of CERTIFICATE_VARIABLES that `env` sets, each as it holds it,
 * when it is set and not empty: where the host keeps the certificates a
 * workerd started there trusts, which are the host's to name.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function trustedCertificateVariables(env) {
  /** @type {Record<string, string>} */
  const named = {};
  for (const variable of Object.values(CERTIFICATE_VARIABLES)) {
    const value = env[variable];
    if (value) named[variable] = value;
  }
  return named;
}
