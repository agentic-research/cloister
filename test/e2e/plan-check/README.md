# plan-check fixtures

The CI job `plan-check-action` runs `actions/plan-check` against the sample
plan `test/fixtures/terraform/kubernetes-plan.show.json` with each directory
here:

- `matches/cluster.toml` is drafted from that plan by `cloister inspect
  --draft --env prod --name plan-check`, unedited. The check must pass.
- `undeclared/cluster.toml` is the same file without `probe`'s connection to
  `server` and the env row that names it. The plan still makes that call, and
  still sets that variable, so the check must fail, with two undeclared
  findings: the call, and the variable the bundle no longer declares.

The job also checks `matches/` with `locked: true`. That check must fail with
three contradicted findings: the file names each image by tag, as the plan
does, and `--locked` holds a workload's image only to the digest its bundle is
pinned by (ADR-0083 §5).

`cli/test/facts/kubernetes-plan.test.mjs` holds both files to this, and runs
each check as the job does, so a change to the sample plan that leaves them
behind fails `task lint`, and not only this job. To draft `matches/` again,
run the command above on a copy of the plan that git does not track, since
cloister refuses one it does, and make the same change to `undeclared/`.
