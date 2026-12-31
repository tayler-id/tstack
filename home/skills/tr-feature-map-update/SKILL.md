---
name: tr-feature-map-update
description: Changes the project's features.yml after planning, moving a feature planned to in_progress when its slice starts and to done when its checks pass, and adding, splitting or dropping features when the plan changes, with docs/plan.md kept in step. Use when a slice starts or finishes, when the plan gains or loses a feature, or when tr-review checks that the map matches the code.
---

# Update the feature map

`tr-feature-map` writes `features.yml` during planning. This skill is the only way it changes
after that, so the map always says what's built.

Where the user's or the repository's rules name another place for the plan, use that place
wherever this skill says `docs/plan.md`.

## Status moves

| Move | When | Who calls this skill |
|---|---|---|
| `planned` to `in_progress` | the slice for that feature starts, before any code | `tr-slice` step 1 |
| `in_progress` to `done` | the feature's tests, scenario and skill section exist and all four checks pass | `tr-slice` step 5, after `tr-verifier-update` |
| `done` back to `in_progress` | a check that passed now fails, or review finds a missing piece | `tr-review`, or whoever finds it |

Never skip `in_progress`, and never mark `done` on tests alone. `done` needs all four:

```sh
uv run pytest
uv run <app>-verify features check
uv run <app>-verify up && uv run <app>-verify run <id>
uv run <app>-verify run all
```

Only one feature should be `in_progress` at a time, unless the plan runs slices in parallel.

## Plan changes

| Change | Map | Plan |
|---|---|---|
| A new feature | add an entry with the `tr-feature-map` shape, `planned`, with a rule | add its task and put the number on the entry |
| One feature turns out to be two | split it into two entries, each with its own rule | split the task |
| A feature is dropped | delete the entry, and its scenario and skill section if built | delete the task |
| A rule changes | edit `rule`, then rerun its scenario, which must now prove the new rule | note the change in the task |

After any change, run `uv run <app>-verify features check`. Before the verifier exists, check by
hand that each entry has an id, status, summary, rule, endpoints and a task in the plan.

## Checklist

- [ ] The status matches reality: no `done` feature with a failing check, no built feature still `planned`
- [ ] Every entry's task exists in `docs/plan.md`, and every feature task has an entry
- [ ] `features check` passes
