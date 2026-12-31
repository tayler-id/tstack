---
name: tr-verifier-build
description: Sets up a new service's verifier in its first task, the feature map (features.yml), a verifier CLI that checks each feature over HTTP, the project's own verify skill, and a feature-grouped folder layout whose boundaries a test enforces. Use when tr-plan writes task 1 of a backend service, when starting a service from an empty folder, or when a project has no features.yml or verifier yet.
---

# Build the verifier

Before building, tell the user in the conversation what you're about to build and why: a CLI,
`<app>-verify`, that starts the service and checks every finished feature over HTTP, the
`features.yml` checks that keep it in step with the feature map, and the project's verify skill
that teaches the next agent how to run it. Make sure `docs/plan.md` has a
`## Feature map and verifier` section that says the same thing, and add it if it's missing.

Where the user's or the repository's rules name another place for the plan, use that place
wherever this skill says `docs/plan.md`.
Where those rules say `.claude/` or AGENTS.md needs approval or stays out of the repository, leave
both uncommitted and tell the user.

A verifier is a small CLI that starts the service and checks every finished feature from
outside, over HTTP, the way a client sees it. It never imports app code, so a bug shared by the
app and its tests can't hide. Three things grow with the project, one entry per feature:

| Piece | What it holds |
|---|---|
| `features.yml` | the feature map: one entry per feature with its id, status, endpoints and plan task |
| `verifier/scenarios/` | one registered scenario per feature id, calling the real endpoints |
| `.claude/skills/<app>-verify/SKILL.md` | the project's verify skill, one `### <id>` section per feature |

`tr-feature-map` writes `features.yml` during planning, every feature `planned`. This skill builds the verifier around it in task 1, and `tr-verifier-update` fills it in for every feature.

## Folder layout

Invoke the `tr-architecture` skill first. It sets up the feature folders, discovery and the boundary
tests, including the rule that `verifier/` never imports `app/`. The verifier lives in:

```
verifier/              cli.py, features.py, report.py, runner.py, stack.py
verifier/scenarios/    __init__.py (registry that imports every module) and one module per feature
features.yml
.claude/skills/<app>-verify/SKILL.md
```

## The CLI

Name it `<app>-verify` and register it in `pyproject.toml` under `[project.scripts]`, with
`typer` and `httpx` as main dependencies, since the verifier is shipped code.

| Command | What it does |
|---|---|
| `<app>-verify up [--reset]` | starts Postgres, migrates, seeds, starts the API on a fixed port and waits for `/health`. Safe to repeat. Always restarts the API it started, so it runs the current code |
| `<app>-verify down` | stops the API it started, then Postgres |
| `<app>-verify run <id>` / `run all` | runs one scenario, or every feature marked `done`, and prints a JSON report |
| `<app>-verify features check` | checks that features.yml, the scenarios and the project skill agree |

Rules for the CLI:

- **Output is JSON on stdout,** one object per run: `{"features": [{"id": ..., "passed": bool,
  "checks": [{"name", "passed", "expected", "actual", "request"}]}]}`. Agents read it, so no
  prose and no colors.
- **Exit codes.** 0 means everything passed, 1 means a check failed, 2 means bad input or a broken
  feature map, and 3 means the stack couldn't start or be reached. Only `httpx.ConnectError` and
  `httpx.TimeoutException` become 3. Anything else crashes loudly.
- **A scenario that raises becomes one failed check** named "the scenario ran to completion",
  with the exception as `actual`, so the report stays JSON.
- **`up` only stops processes it started.** It writes the API's pid to `.verify/api.pid` and,
  before stopping it, checks that pid still belongs to its own command line. It refuses to start
  when the port is held by something else. Put `.verify/` in `.gitignore`.
- **Pick a fixed port** that isn't taken on this machine, check it with `lsof -i :<port>`, and
  write it in AGENTS.md.

The scenario registry, `verifier/scenarios/__init__.py`:

```python
Scenario = Callable[[httpx.Client], list[Check]]
SCENARIOS: dict[str, Scenario] = {}


def scenario(feature_id: str) -> Callable[[Scenario], Scenario]:
    def register(func: Scenario) -> Scenario:
        if feature_id in SCENARIOS:
            raise ValueError(f"scenario {feature_id!r} is registered twice")
        SCENARIOS[feature_id] = func
        return func
    return register


# Import every scenario module, so a new feature never edits this file.
for module in pkgutil.iter_modules(__path__):
    importlib.import_module(f"{__name__}.{module.name}")
```

## The feature map and its check

Each `features.yml` entry:

```yaml
- id: borrow-copy               # kebab-case, unique
  status: planned               # planned, in_progress or done
  summary: A member borrows a copy that nobody else holds
  rule: A copy is out to only one member at a time
  endpoints: [POST /loans]      # quote any path with {param}: ["GET /books/{book_id}"]
  task: 3                       # a task number from docs/plan.md
```

`features check` exits 2 and names every problem when:

- an id repeats, or a status isn't `planned`, `in_progress` or `done`
- a summary is empty, or an endpoint isn't written like `GET /health`
- a task number isn't in `docs/plan.md`
- a `done` entry has no registered scenario, or no `### <id>` section in the project skill
- a scenario or a skill section has no entry

It must pass while features are `planned` or `in_progress`, so the map can list the whole plan and a half-built feature never blocks other work.

## The project's verify skill

Write `.claude/skills/<app>-verify/SKILL.md` with these parts:

1. Frontmatter naming the CLI and when to use it: to verify the service or one feature, after
   building a feature, before marking one `done`, or to explain a report or exit code.
2. Start and stop: the `up`, `down` and `--reset` commands, the port, and where logs go.
3. Run: `run <id>`, `run all`, `features check`.
4. Reading a report: the JSON shape and the four exit codes, with what to do for each.
5. One `### <id>` section per feature, added by `tr-verifier-update`.

## Task 1 checklist

- [ ] `tr-architecture`'s checklist is done, including the verifier boundary rule
- [ ] `<app>-verify up`, `run health`, `features check` and `down` all work, and exit codes match
- [ ] `features.yml` from `tr-feature-map` passes `features check`, and `health` is `done` with its scenario and `### health` section
- [ ] AGENTS.md says to use `tr-verifier-update` for every feature and names the port
