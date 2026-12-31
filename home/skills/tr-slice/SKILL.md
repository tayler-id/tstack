---
name: tr-slice
description: Delivers changes incrementally. Use when implementing any feature or change that touches more than one file. Use when you're about to write a large amount of code at once, or when a task feels too big to land in one step.
---

# Incremental Implementation

## Overview

Build in thin vertical slices — implement one piece, test it, verify it, then expand. Avoid implementing an entire feature in one pass. Each increment should leave the system in a working, testable state. This is the execution discipline that makes large features manageable.

## When to Use

- Implementing any multi-file change
- Building a new feature from a task breakdown
- Refactoring existing code
- Any time you're tempted to write more than ~100 lines before testing

**When NOT to use:** Single-file, single-function changes where the scope is already minimal.

## The increment cycle

For a backend service, slice 0 sets up the project and slice 1 writes the migration. After the migration, run `psql -d <db> -c '\d <table>'` to show the constraints exist in the database. From then on, each slice is one endpoint plus the rule it proves, in the order the plan gives, hardest rule first.

For each slice:

1. **Name it in one line,** the endpoint and the rule, such as "`POST /orders`, an order number can't be used twice". If the feature is new, run the project's `scripts/new_feature.py <name>` as the `tr-architecture` skill says, and build only inside that folder. If the project has a `features.yml`, invoke the `tr-feature-map-update` skill to move the feature's entry from `planned` to `in_progress`, then invoke the `tr-verifier-update` skill and keep it open for step 5.
2. **Write the tests first,** named after the rule, like `test_duplicate_returns_409`. Run them and watch them fail for the reason you expect. `tr-tdd` covers how.
3. **Write just enough code to pass.** Run the tests again and show green.
4. **Run it for real.** Send one request to the running server with `curl`, then read the row it wrote with `psql`.
5. **Update the verifier and the map.** Finish the `tr-verifier-update` skill's steps, the feature's scenario and its `### <id>` skill section. When `pytest`, `features check`, `run <id>` and `run all` all pass, invoke the `tr-feature-map-update` skill to move the entry to `done`. Skip this only in a project with no verifier.
6. **Commit.** Run `git diff --stat` to check that only this slice's files changed, then commit with a message that names the rule.

### Break the hardest rule

A test you've never seen fail proves nothing. For the hardest rule in each slice, break it on purpose. Drop the constraint or comment out the guard, run the test with `PYTHONDONTWRITEBYTECODE=1`, and watch it go red. Then restore the file byte for byte, delete its `__pycache__`, and watch it go green.

### Question each slice before the next

| Ask | What you're looking for |
|---|---|
| Runs twice? | A retry or a double click makes two rows |
| Two at once? | Check-then-insert lets both through. A constraint or a guarded update fixes it |
| Fails halfway? | Something already happened. Commit before emails or outside calls |
| Missing, blank or wrong value? | A 500 where a 422 belongs |
| Does the test prove the rule? | It would still pass if the code were wrong |

Each problem you find becomes a test in this slice, or a new task in the plan if it's bigger than the slice.

## Slicing Strategies

### Vertical Slices (Preferred)

Build one complete path through the stack:

```
Slice 1: Create a task (DB + API + basic UI)
    → Tests pass, user can create a task via the UI

Slice 2: List tasks (query + API + UI)
    → Tests pass, user can see their tasks

Slice 3: Edit a task (update + API + UI)
    → Tests pass, user can modify tasks

Slice 4: Delete a task (delete + API + UI + confirmation)
    → Tests pass, full CRUD complete
```

Each slice delivers working end-to-end functionality.

### Contract-First Slicing

When backend and frontend need to develop in parallel:

```
Slice 0: Define the API contract (types, interfaces, OpenAPI spec)
Slice 1a: Implement backend against the contract + API tests
Slice 1b: Implement frontend against mock data matching the contract
Slice 2: Integrate and test end-to-end
```

### Risk-First Slicing

Tackle the riskiest or most uncertain piece first:

```
Slice 1: Prove the WebSocket connection works (highest risk)
Slice 2: Build real-time task updates on the proven connection
Slice 3: Add offline support and reconnection
```

If Slice 1 fails, you discover it before investing in Slices 2 and 3.

## Implementation Rules

### Rule 0: Simplicity First

Before writing any code, ask: "What is the simplest thing that could work?"

After writing code, review it against these checks:
- Can this be done in fewer lines?
- Are these abstractions earning their complexity?
- Would a staff engineer look at this and say "why didn't you just..."?
- Am I building for hypothetical future requirements, or the current task?

```
SIMPLICITY CHECK:
✗ Generic EventBus with middleware pipeline for one notification
✓ Simple function call

✗ Abstract factory pattern for two similar components
✓ Two straightforward components with shared utilities

✗ Config-driven form builder for three forms
✓ Three form components
```

Three similar lines of code is better than a premature abstraction. Implement the naive, obviously-correct version first. Optimize only after correctness is proven with tests.

### Rule 0.5: Scope Discipline

Touch only what the task requires.

Do NOT:
- "Clean up" code adjacent to your change
- Refactor imports in files you're not modifying
- Remove comments you don't fully understand
- Add features not in the spec because they "seem useful"
- Modernize syntax in files you're only reading

If you notice something worth improving outside your task scope, note it — don't fix it:

```
NOTICED BUT NOT TOUCHING:
- src/utils/format.ts has an unused import (unrelated to this task)
- The auth middleware could use better error messages (separate task)
→ Want me to create tasks for these?
```

### Rule 1: One Thing at a Time

Each increment changes one logical thing. Don't mix concerns:

**Bad:** One commit that adds a new component, refactors an existing one, and updates the build config.

**Good:** Three separate commits — one for each change.

### Rule 2: Keep It Compilable

After each increment, the project must build and existing tests must pass. Don't leave the codebase in a broken state between slices.

### Rule 3: Feature Flags for Incomplete Features

If a feature isn't ready for users but you need to merge increments:

```typescript
// Feature flag for work-in-progress
const ENABLE_TASK_SHARING = process.env.FEATURE_TASK_SHARING === 'true';

if (ENABLE_TASK_SHARING) {
  // New sharing UI
}
```

This lets you merge small increments to the main branch without exposing incomplete work.

### Rule 4: Safe Defaults

New code should default to safe, conservative behavior:

```typescript
// Safe: disabled by default, opt-in
export function createTask(data: TaskInput, options?: { notify?: boolean }) {
  const shouldNotify = options?.notify ?? false;
  // ...
}
```

### Rule 5: Rollback-Friendly

Each increment should be independently revertable:

- Additive changes (new files, new functions) are easy to revert
- Modifications to existing code should be minimal and focused
- Database migrations should have corresponding rollback migrations
- Avoid deleting something in one commit and replacing it in the same commit — separate them

## Working with Agents

When directing an agent to implement incrementally:

```
"Let's implement Task 3 from the plan.

Start with just the database schema change and the API endpoint.
Don't touch the UI yet — we'll do that in the next increment.

After implementing, run `uv run pytest` and the footgun scanner to
verify nothing is broken."
```

Be explicit about what's in scope and what's NOT in scope for each increment.

## Increment Checklist

After each increment, verify:

- [ ] The slice is one endpoint and one rule, and does both completely
- [ ] Its tests are named after the rule and went red before green
- [ ] The hardest rule was broken on purpose, went red, and went green restored
- [ ] All tests pass (`uv run pytest`)
- [ ] The footgun scanner shows nothing new (`uv run ~/.claude/skills/tr-spec/footguns/scan/scan.py .`)
- [ ] One real request worked, and its row is in `psql`
- [ ] The five questions are answered, each with a test or a new task
- [ ] `git diff --stat` shows only this slice's files, and the commit message names the rule

**Note:** Run each verification command after a change that could affect it. After a successful run, don't repeat the same command unless the code has changed since — re-running on unchanged code adds no information.

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "I'll test it all at the end" | Bugs compound. A bug in Slice 1 makes Slices 2-5 wrong. Test each slice. |
| "The tests pass, so the rule holds" | Only if you've seen them fail. Break the rule and watch the test go red. |
| "The tests cover it, no need to curl it" | Tests run against a rolled-back test database. One real request against the dev database shows the row exists. |
| "It's faster to do it all at once" | It *feels* faster until something breaks and you can't find which of 500 changed lines caused it. |
| "These changes are too small to commit separately" | Small commits are free. Large commits hide bugs and make rollbacks painful. |
| "I'll add the feature flag later" | If the feature isn't complete, it shouldn't be user-visible. Add the flag now. |
| "This refactor is small enough to include" | Refactors mixed with features make both harder to review and debug. Separate them. |
| "Let me run the build command again just to be sure" | After a successful run, repeating the same command adds nothing unless the code has changed since. Run it again after subsequent edits, not as reassurance. |

## Red Flags

- More than 100 lines of code written without running tests
- Multiple unrelated changes in a single increment
- "Let me just quickly add this too" scope expansion
- Skipping the test/verify step to move faster
- Build or tests broken between increments
- Large uncommitted changes accumulating
- Building abstractions before the third use case demands it
- Touching files outside the task scope "while I'm here"
- Creating new utility files for one-time operations
- Running the same build/test command twice in a row without any intervening code change

## Verification

After completing all increments for a task:

- [ ] Each increment was individually tested and committed
- [ ] The full test suite passes
- [ ] The build is clean
- [ ] The feature works end-to-end as specified
- [ ] No uncommitted changes remain
