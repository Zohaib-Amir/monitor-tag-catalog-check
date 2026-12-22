# Sample data

Everything under `fixtures/` is made-up sample data for the demo and tests. No file describes a real service, team or monitor.

- `before/`: a CloudFormation-style template whose tags use the metric name and an old team name, plus a monitor JSON without a service tag.
- `after/`: the same repo after `--fix` and a manual team-tag change.
- `needs-review/`: a `!Sub` that cannot be resolved and a monitor without a team tag. `--fix` changes nothing here.
