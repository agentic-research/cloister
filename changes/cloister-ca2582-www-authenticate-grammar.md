### 2026-12 — The registry probe reads a 401's challenge as RFC 9110 writes one

- When a registry answers 401, `cluster resolve` asks the token service its
  `WWW-Authenticate` challenge names for an anonymous token, at the realm,
  service and scope the challenge gives. The challenge was found by a pattern
  and split at every comma, so a quoted scope that holds one, as Docker's
  token service writes `repository:<name>:pull,push`, was sent cut short, a
  `Bearer` inside another challenge's quoted parameter was taken for the
  Bearer challenge, and an escaped character kept its backslash. The field is
  now read by RFC 9110's grammar (§11.6.1): a list of challenges, each a
  scheme and then a token68 or parameters whose values are tokens or quoted
  strings, the scheme and each parameter's name read case-insensitively. A
  field the grammar does not write, a parameter written twice in one
  challenge, a field with no Bearer challenge and one with two are
  `unauthorized`, each saying why, and nothing more is asked.
- A scope that lists entries with spaces between them is sent as one `scope`
  parameter for each, as the token service reads them.
