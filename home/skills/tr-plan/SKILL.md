---
name: tr-plan
description: Breaks work into ordered tasks. Use when you have a spec or clear requirements and need to break work into implementable tasks. Use when a task feels too large to start, when you need to estimate scope, or when parallel work is possible.
---

# Planning and Task Breakdown

## Overview

Decompose work into small, verifiable tasks with explicit acceptance criteria. Good task breakdown is the difference between an agent that completes work reliably and one that produces a tangled mess. Every task should be small enough to implement, test, and verify in a single focused session.

## When to Use

- You have a spec and need to break it into implementable units
- A task feels too large or vague to start
- Work needs to be parallelized across multiple agents or sessions
- You need to communicate scope to a human
- The implementation order isn't obvious

**When NOT to use:** Single-file changes with obvious scope, or when the spec already contains well-defined tasks.

## The Planning Process

### Step 1: Enter Plan Mode

Before writing any code, operate in read-only mode:

- Read the spec and relevant codebase sections
- Identify existing patterns and conventions
- Map dependencies between components
- Note risks and unknowns

**Do NOT write code during planning.** The output is a plan document, not implementation.

### Step 2: Identify the Dependency Graph

Map what depends on what:

```
Database schema
    │
    ├── API models/types
    │       │
    │       ├── API endpoints
    │       │       │
    │       │       └── Frontend API client
    │       │               │
    │       │               └── UI components
    │       │
    │       └── Validation logic
    │
    └── Seed data / migrations
```

Implementation order follows the dependency graph bottom-up: build foundations first.

### Step 3: Slice Vertically

Instead of building all the database, then all the API, then all the UI — build one complete feature path at a time:

**Bad (horizontal slicing):**
```
Task 1: Build entire database schema
Task 2: Build all API endpoints
Task 3: Build all UI components
Task 4: Connect everything
```

**Good (vertical slicing):**
```
Task 1: User can create an account (schema + API + UI for registration)
Task 2: User can log in (auth schema + API + UI for login)
Task 3: User can create a task (task schema + API + UI for creation)
Task 4: User can view task list (query + API + UI for list view)
```

Each vertical slice delivers working, testable functionality.

### Step 4: Write Tasks

Each task follows this structure:

```markdown
## Task [N]: [Short descriptive title]

**Description:** One paragraph explaining what this task accomplishes.

**Acceptance criteria:**
- [ ] [Specific, testable condition]
- [ ] [Specific, testable condition]

**Verification:**
- [ ] Tests pass: `npm test -- --grep "feature-name"`
- [ ] Build succeeds: `npm run build`
- [ ] Manual check: [description of what to verify]

**Dependencies:** [Task numbers this depends on, or "None"]

**Footguns:** `where-is-none`, `post-200` [ids tagged with this task in the Footguns table, or "None"]

**Files likely touched:**
- `src/path/to/file.ts`
- `tests/path/to/test.ts`

**Estimated scope:** [Small: 1-2 files | Medium: 3-5 files | Large: 5+ files]
```

### Step 5: Map stack footguns to tasks

A footgun is a default, or the obvious way to write something, that quietly does the wrong thing. `~/.claude/skills/tr-spec/footguns/` has one file per stack layer, and every row in it names the mistake, what happened when it was set off on purpose, and the fix. Do this step for every plan that names a stack, with or without a spec, without being asked.

Read the file for each layer the plan uses, and only those:

| The stack uses | Read |
|---|---|
| Python | `footguns/python.md` |
| FastAPI or Pydantic | `footguns/fastapi-pydantic.md` |
| SQLAlchemy, Alembic or psycopg | `footguns/sqlalchemy-alembic.md` |
| Postgres, from any language | `footguns/postgres.md` |
| TypeScript or JavaScript | `footguns/typescript.md` |
| React | `footguns/react.md` |
| Next.js | `footguns/nextjs.md` |

Each row in those files is one known mistake. Go through every row and decide which of three cases it is:

1. **This plan writes code where the mistake can happen.** Add a row to the table. In the Rule column, write exactly what this project's code will do to avoid it. For `detached`, write "`sessionmaker(engine, expire_on_commit=False)`, because `POST /orders` reads `order.customer.name` after commit", not "avoid detached instances". In the Task column, write the number of the task that first writes that code. If every task from then on must follow the rule, such as "routes are plain `def`", write `AGENTS.md`, and the task that creates AGENTS.md adds the rule there.
2. **A design decision already makes the mistake impossible.** Put the id on the "Already handled" line with the decision in parentheses, such as `check-then-insert` (unique index on `orders.number`).
3. **This plan never writes that kind of code.** Leave the ids out and name the area on the "Not relevant" line, such as money, jsonb or auth.

If the spec already has a `## Footguns` section in this shape, copy it and fill in only the Task column.

Last, copy each table row's ids onto the **Footguns** line of the task it names, so whoever builds that task sees them. If a rule changes what a task has to build, add it to that task's acceptance criteria too.

Keep this exact shape so tools can parse it:

```markdown
## Footguns

From `~/.claude/skills/tr-spec/footguns/` for Python, FastAPI/Pydantic, SQLAlchemy/Alembic and Postgres. Rows tagged `AGENTS.md` go into the rules file in Task 3.

| Check | Rule | Task |
|---|---|---|
| `where-is-none`, `where-and-or` | Use `.is_(None)`, `.in_()`, `and_()` and `or_()` in SQLAlchemy filters, never Python `is`, `in`, `and` or `or` | AGENTS.md |
| `post-200` | `POST /orders` declares `status_code=201` | 4 |

Already handled by the plan: `check-then-insert` (unique index on `orders.number`), `enum-name` (text plus CHECK instead of a Postgres enum).

Not relevant here: money and rounding, jsonb, CORS, auth and cookies.
```

- The Check column holds one or more row ids, each in backticks, separated by commas. Group ids in one row only when one rule fixes all of them.
- The Task column holds task numbers (`1`, `5, 6`, `5 to 9`), `AGENTS.md`, or both.
- Each id appears once in the whole section.
- If no layer of the stack has a footgun file, keep the heading and write one line naming the layers that have none.

### Step 6: Order and Checkpoint

Arrange tasks so that:

1. Dependencies are satisfied (build foundation first)
2. Each task leaves the system in a working state
3. Verification checkpoints occur after every 2-3 tasks
4. High-risk tasks are early (fail fast)
5. For a backend service, task 1 sets up the project and task 2 writes the migration. After that, each task is one endpoint plus the rule it proves, hardest rule first. `tr-slice` builds each one.
6. Before writing tasks for a backend service, invoke the `tr-feature-map` skill and follow it to write `features.yml`, every feature with its rule, all `planned`. Write one task per feature in the map's order, and put each task's number back on its entry. When the plan later gains, splits or drops a feature, invoke the `tr-feature-map-update` skill so the map and the plan change together.
7. Task 1's acceptance criteria say "invoke the `tr-architecture` skill" (feature folders, discovery, the generator, boundary and one-writer tests, the exceptions file) and then "invoke the `tr-verifier-build` skill" (the `<app>-verify` CLI that checks `features.yml`, and the project's verify skill).
8. Explain both in the conversation before writing the plan, then again in the plan's `## Feature map and verifier` section. Tell the user, in a few plain sentences:
   - you'll keep a feature map, `features.yml`, with one entry per feature, its rule and its task, and each entry moves from `planned` to `in_progress` to `done` as it's built;
   - task 1 builds a verifier CLI, `<app>-verify`, that starts the service and checks every `done` feature over HTTP, without importing app code;
   - every feature task adds its scenario to the CLI and a section to the project's verify skill, so the user can run `<app>-verify run all` at any point and see what works.
   Then show the feature map and ask whether the features and their rules are right before writing tasks. Every later task names its feature id and says "invoke the `tr-verifier-update` skill" in its acceptance criteria.

Add explicit checkpoints:

```markdown
## Checkpoint: After Tasks 1-3
- [ ] All tests pass
- [ ] Application builds without errors
- [ ] Core user flow works end-to-end
- [ ] Review with human before proceeding
```

## Task Sizing Guidelines

| Size | Files | Scope | Example |
|------|-------|-------|---------|
| **XS** | 1 | Single function or config change | Add a validation rule |
| **S** | 1-2 | One component or endpoint | Add a new API endpoint |
| **M** | 3-5 | One feature slice | User registration flow |
| **L** | 5-8 | Multi-component feature | Search with filtering and pagination |
| **XL** | 8+ | **Too large — break it down further** | — |

If a task is L or larger, it should be broken into smaller tasks. An agent performs best on S and M tasks.

**When to break a task down further:**
- It would take more than one focused session (roughly 2+ hours of agent work)
- You cannot describe the acceptance criteria in 3 or fewer bullet points
- It touches two or more independent subsystems (e.g., auth and billing)
- You find yourself writing "and" in the task title (a sign it is two tasks)

## Plan Document Template

```markdown
# Implementation Plan: [Feature/Project Name]

## Overview
[One paragraph summary of what we're building]

## Architecture Decisions
- [Key decision 1 and rationale]
- [Key decision 2 and rationale]

## Task List

### Phase 1: Foundation
- [ ] Task 1: ...
- [ ] Task 2: ...

### Checkpoint: Foundation
- [ ] Tests pass, builds clean

### Phase 2: Core Features
- [ ] Task 3: ...
- [ ] Task 4: ...

### Checkpoint: Core Features
- [ ] End-to-end flow works

### Phase 3: Polish
- [ ] Task 5: ...
- [ ] Task 6: ...

### Checkpoint: Complete
- [ ] All acceptance criteria met
- [ ] Ready for review

## Feature map and verifier
[What features.yml holds and how statuses move, what the <app>-verify CLI checks and how to run it, and that each feature task adds its scenario and verify-skill section. List the features from the map with their rules and tasks.]

## Footguns
[Table and two lines from Step 5]

## Risks and Mitigations
| Risk | Impact | Mitigation |
|------|--------|------------|
| [Risk] | [High/Med/Low] | [Strategy] |

## Open Questions
- [Question needing human input]
```

## Parallelization Opportunities

When multiple agents or sessions are available:

- **Safe to parallelize:** Independent feature slices, tests for already-implemented features, documentation
- **Must be sequential:** Database migrations, shared state changes, dependency chains
- **Needs coordination:** Features that share an API contract (define the contract first, then parallelize)

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "I'll figure it out as I go" | That's how you end up with a tangled mess and rework. 10 minutes of planning saves hours. |
| "The tasks are obvious" | Write them down anyway. Explicit tasks surface hidden dependencies and forgotten edge cases. |
| "Planning is overhead" | Planning is the task. Implementation without a plan is just typing. |
| "I can hold it all in my head" | Context windows are finite. Written plans survive session boundaries and compaction. |

## Red Flags

- Starting implementation without a written task list
- Tasks that say "implement the feature" without acceptance criteria
- No verification steps in the plan
- All tasks are XL-sized
- No checkpoints between tasks
- Dependency order isn't considered
- The plan names a stack but has no `## Footguns` section

## Verification

Before starting implementation, confirm:

- [ ] Every task has acceptance criteria
- [ ] Every task has a verification step
- [ ] Task dependencies are identified and ordered correctly
- [ ] No task touches more than ~5 files
- [ ] Checkpoints exist between major phases
- [ ] The plan has a `## Footguns` section, and each table row's ids appear on its task's **Footguns** line
- [ ] The human has reviewed and approved the plan
