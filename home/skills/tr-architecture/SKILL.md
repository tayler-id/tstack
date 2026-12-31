---
name: tr-architecture
description: Sets up a backend service's codebase so an agent's locally obvious change is the globally correct one, with feature-owned folders, a new-feature generator, routes, models and scenarios discovered from reserved files, boundary tests whose failures name the supported path, one writer per table, and a reviewed exceptions file. Use in task 1 of a new service, when a new feature starts, or when a change crosses feature boundaries.
---

# Agent-friendly architecture

Coding agents copy the nearest pattern, edit the file already open, take the shortest path that
compiles, and follow the request even when it breaks an invariant. Design for that, following
these five rules:

1. The conventional path takes fewer decisions than a shortcut.
2. Forbidden dependencies fail mechanically.
3. Every table has one obvious writer.
4. New feature work adds isolated files instead of editing shared lists.
5. Exceptions are narrow, explicit, and reviewed as architecture changes.

Put each rule in the strongest place it fits: the codebase first, then a test, then AGENTS.md,
then a skill. A rule an agent can only read about is the weakest kind.

## Layout

```
app/core/              settings, database, errors, logging. Shared plumbing, no feature code
app/<feature>/         __init__.py, models.py, schemas.py, routes.py, service.py
app/main.py            builds the app and discovers routers
tests/<feature>/       mirrors app/
tests/test_boundaries.py
tests/boundary_exceptions.txt
verifier/              the verifier, see tr-verifier-build
scripts/new_feature.py
```

A feature owns its folder, its tables and its routes. Another feature reaches it only through
its `service.py`.

## Task 1 builds these five pieces

### 1. Discovery from reserved files (rule 4)

`app/main.py` finds every feature's router, so adding a feature never edits `main.py`:

```python
import importlib
from pathlib import Path

FEATURES = Path(__file__).parent

for routes_file in sorted(FEATURES.glob("*/routes.py")):
    module = importlib.import_module(f"app.{routes_file.parent.name}.routes")
    app.include_router(module.router)
```

Do the same for `migrations/env.py`, importing every `app/*/models.py`, and for
`verifier/scenarios/__init__.py`, importing every module in the package with `pkgutil`. Then a
model or a scenario can't be forgotten.

### 2. The generator (rule 1)

`uv run python scripts/new_feature.py <name>` creates the feature's folder and stubs:

- `app/<name>/__init__.py`, `models.py`, `schemas.py`, `service.py`
- `app/<name>/routes.py` with `router = APIRouter(prefix="/<name>", tags=["<name>"])`
- `tests/<name>/__init__.py`, with no placeholder test, since a test that passes on an empty
  feature proves nothing
- `verifier/scenarios/<name>.py` with the imports and no registered scenario

It refuses a name that isn't snake_case or a folder that already exists. Write a test that runs
it in a temporary directory and checks the files and the refusal.

### 3. Boundary tests that name the supported path (rule 2)

`tests/test_boundaries.py` walks every import with `ast` and fails on these. Each failure message
says what to do instead.

| Rule | Failure message |
|---|---|
| `app/core` imports no feature | `app.core.db imports app.loans. Move the shared piece into app/core, or pass it in from the feature.` |
| A feature imports another feature only through its `service` | `app.loans.routes imports app.members.models. Call app.members.service instead.` |
| A `routes.py` imports no other feature at all | `app.loans.routes imports app.members.service. Routes call their own service, and the service calls other features.` |
| `verifier/` imports nothing from `app/` | `verifier/scenarios/loans.py imports app.loans. The verifier checks the API over HTTP only.` |

```python
def feature_of(module: str) -> str | None:
    parts = module.split(".")
    return parts[1] if len(parts) > 1 and parts[0] == "app" and parts[1] != "core" else None
```

Each rule must go red once. Add a bad import, run the test, read the message, restore the file
byte for byte, and confirm green.

### 4. One writer per table (rule 3)

A table's model lives in its feature's `models.py`, and only that feature's `service.py`
constructs it or passes it to `insert`, `update` or `delete`. The test collects each feature's
model class names, then flags any construction or write call on them from another feature:
`app.loans.service builds Member. Members are written only by app.members.service, so add a
function there.`

### 5. Reviewed exceptions (rule 5)

`tests/boundary_exceptions.txt` lists the only allowed exceptions, one per line, each with a
reason:

```
app.reports.service -> app.loans.models   # read-only report query; loans has no list function yet
```

The boundary tests skip a listed pair and fail on a line with no reason. It starts empty.
`tr-review` treats any change to this file as an architecture change and reviews the reason.

## When a new feature starts

Run `scripts/new_feature.py <name>` first, then build inside the new folder. If the feature
needs another feature's data, add a function to that feature's `service.py` and call it. If
that seems impossible, the exception goes in `boundary_exceptions.txt` with its reason, never in
a quiet import.

## For the project's AGENTS.md

Task 1 copies this summary in:

```markdown
## Architecture
- One folder per feature under app/. Start a feature with `uv run python scripts/new_feature.py <name>`.
- Features reach each other only through service.py. Routes call only their own service.
- Each table is written only by its own feature's service.
- app/core holds no feature code, and verifier/ never imports app/.
- An exception goes in tests/boundary_exceptions.txt with a reason, and review checks it.
```

## Checklist

- [ ] `main.py`, `migrations/env.py` and the scenario registry discover features from reserved files
- [ ] `scripts/new_feature.py` creates a feature and refuses a bad or existing name, with a test
- [ ] Each boundary rule and the one-writer rule went red with a bad change, naming the fix
- [ ] `tests/boundary_exceptions.txt` exists, empty, and a line with no reason fails
- [ ] The project's AGENTS.md has the architecture summary
