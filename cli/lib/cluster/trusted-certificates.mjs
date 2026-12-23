// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a workerd reads the certificates it trusts (ADR-0013, amended
// 2026-12-20). The gateway's `internet` service checks a server's certificate
// against them (Inv 22), and so does the one Miniflare defines for the workerd
// each `wrangler dev` starts, with the same `tlsOptions`.

/**
 * Where workerd reads the certificates `trustBrowserCas` trusts: one file of
 * them, and one directory it asks for a file named by a hash of the subject it
 * is looking for. The two are built into its TLS library, and each is replaced
 * by the one its variable names, in workerd's environment. The schema says
 * none of this, so lint/test/workerd-outbound-tls.test.mjs watches workerd
 * open each. The image names its file by the variable (apko.yaml), and
 * `task serve:local` (dev/serve-local.mjs) and each `wrangler dev` a run
 * starts (`wranglerEnvironment`, cli/lib/harness/environment.mjs) are given
 * both from the shell (`trustedCertificateVariables`).
 */
export const TRUSTED_CERTIFICATES = Object.freeze({
  file: "/etc/ssl/cert.pem",
  directory: "/etc/ssl/certs",
  fileVariable: "SSL_CERT_FILE",
  directoryVariable: "SSL_CERT_DIR",
});

/**
 * The variables of TRUSTED_CERTIFICATES that `env` sets, each as it holds it,
 * when it is set and not empty: where the host keeps the certificates a
 * workerd started there trusts, which are the host's to name.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function trustedCertificateVariables(env) {
  /** @type {Record<string, string>} */
  const named = {};
  for (const variable of [TRUSTED_CERTIFICATES.fileVariable, TRUSTED_CERTIFICATES.directoryVariable]) {
    const value = Object.hasOwn(env, variable) ? env[variable] : undefined;
    if (typeof value === "string" && value !== "") named[variable] = value;
  }
  return named;
}
