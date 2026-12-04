# Open-source plan fixtures

`jsr-plan.show.json` is a trimmed `tofu show -json` of an offline plan of the
`terraform/` directory of https://github.com/jsr-io/jsr at commit
`1624825e0783b6921e99693e10e30ae67b44119b`.

- License: MIT. Copyright 2024 the JSR authors.
- The plan was produced offline with OpenTofu 1.10.7; nothing was applied and
  no account was contacted. How:
  - `staging.tfvars` from the repository, and a local backend in place of its
    own (an override file);
  - the build outputs the configuration reads (`../lb/dist`, `../frontend/_fresh`)
    as placeholder files;
  - `-refresh=false`, and `-target` for each resource the fixture keeps;
  - `dummy` for every credential variable (`github_client_secret`,
    `gitlab_client_secret`, `postmark_token`, `postmark_webhook_password`,
    `algolia_admin_api_key`, and `cloudflare_api_token`, padded to its length),
    and `placeholder` for `api_image_id` and `algolia_app_id`. A test checks
    that no credential's value is in the file.
- Trimmed with `node gen/trim-plan-fixture.mjs <plan.show.json> <out.json>`:
  it keeps `format_version`; the `planned_values` resources of mapped types with
  only their mapped attributes (and matching `sensitive_values` entries); for
  the same resources, the `after_unknown` of each `resource_changes` entry,
  reduced to the same attributes; and the root-module `configuration` of each:
  references for the mapped `referenceAttrs`, the constants of the fields the
  mappings read from it, and, for each attribute read from the planned values,
  whether the configuration writes it. Output has sorted keys. Everything else
  is dropped.

Unlike `../cloudflare-state.show.json`, this file is real public data, not a
synthetic fixture, except for the variable values above.
