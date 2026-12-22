# monitor-tag-catalog-check

Checks Datadog monitor `service:` and `team:` tags against a repository's `catalog-info.yaml`. It reads CloudFormation-style YAML `Tags:` lists (resolving `!Sub` and `!Ref` against parameter defaults) and Datadog monitor JSON.

The rules come from [Moving the Pager: Lessons from an AI-Assisted Alerting Migration](https://tech.autoscout24.com/blog/posts/ai-assisted-alerting-migration/), which suggests "CI checks for service tags and existing team ownership". Everything in `fixtures/` is sample data.

```sh
npm ci && npm run demo   # fixtures/before: 3 findings, exit 1; fixtures/after: exit 0
npm test
npm run check -- <repo-dir> [--fix] [--owner-field spec.owner] [--github]
```

| Finding | Rule | Source |
|---|---|---|
| `missing-service`, `service-mismatch` | "A Datadog monitor’s `service:` tag must match the catalog service name, represented by `metadata.name` in `catalog-info.yaml`." | Post |
| near-miss hint | `example_service` vs `example-service` | Post's example |
| `team-mismatch` | "Check existing `team:` tags against catalog ownership." | Post |
| `missing-team` | "do not invent a team tag when one is absent": reported, never added | Post |
| (exit code) | `missing-team` and `cannot-verify` fail the check | Assumption |
| `cannot-verify` | An unresolvable `!Sub` or `!Ref` is not a pass | Assumption |
| owner field | `spec.owner` (Backstage layout); the post names no field | Assumption |

`--fix` rewrites or adds service tags only; the team tag stays for a person. From `npm run demo`:

```
fixed deploy/monitors.yaml:18
  -         - !Sub 'service:${Service}'
  +         - service:example-service
fixed monitors/latency.json:7
  +     "service:example-service",
```

`cui:` and `journey:` tags ([SLO post](https://tech.autoscout24.com/blog/posts/slos-for-critical-user-interactions/)) are left alone. With `--github` each finding is printed as a GitHub Actions error annotation, for a CI step such as `npm run check -- . --github`.

## Limits

- Terraform, CDK, Ruby, on-call flags and SNS integrations from the post are not covered.
- Only tried on sample data. Next: run it read-only on real repositories to count false positives before requiring it.
