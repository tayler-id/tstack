---
name: tr-verifier-update
description: Grows a project's verifier with each feature, adding the features.yml entry, the CLI scenario that checks it over HTTP, and the section in the project's verify skill, then runs the checks that must pass before the feature counts as done. Use when building any feature in a project that has a features.yml, when tr-slice starts or finishes a slice, or when tr-review checks whether a feature is really done.
---

# Update the verifier for a feature

Every feature lands in three places, with the same id in each. Do the steps in this order.

## Before writing code

1. Read `features.yml` and run `<app>-verify features check`. It should pass even when an earlier
   feature is `in_progress`, so a failure here is a real problem to fix first.
2. If the entry isn't `in_progress` yet (`tr-slice` usually moves it first), invoke the
   `tr-feature-map-update` skill to move it, or to add it if it isn't on the map. Its `rule` is what the scenario must prove.

## While building

3. Build the feature test-first with `tr-slice` and `tr-tdd`, inside its own `app/<feature>/`
   folder. If it needs another feature's data, call that feature's `service.py`, never its
   models. `tests/test_boundaries.py` fails if a feature reaches past that.

## Add the scenario

4. Add `verifier/scenarios/<feature>.py`, or extend the feature's existing module, with one
   function registered under the feature's id:

   ```python
   @scenario("borrow-copy")
   def borrow_copy(http: httpx.Client) -> list[Check]:
       copy_id = first_free_copy(http)          # find data through the API, never assume ids
       ok = http.post("/loans", json={"copy_id": copy_id, "member_id": 1})
       again = http.post("/loans", json={"copy_id": copy_id, "member_id": 2})
       return [
           Check("a free copy can be borrowed", ok.status_code == 201, 201, ok.status_code, "POST /loans"),
           Check("a borrowed copy is refused", again.status_code == 409, 409, again.status_code, "POST /loans"),
       ]
   ```

   - Check the rule the feature exists for, not just the happy path. If the rule is "one open
     loan per copy", the scenario must try the second loan.
   - Find ids through list endpoints. Never assume id 1.
   - Clean up what the scenario creates through the API, so `run all` can repeat.
   - Import the new module in `verifier/scenarios/__init__.py`.
   - Import nothing from `app/`.

## Add the skill section

5. Add a `### <id>` section to `.claude/skills/<app>-verify/SKILL.md` with four lines:
   - **Run:** `uv run <app>-verify run <id>`
   - **Checks:** each check the scenario makes, in plain words
   - **Reproduce:** a `curl` for each request, with `-H 'Content-Type: application/json'` on any body
   - **A failure means:** which check points at which likely cause

## Finish

6. Run all four, then invoke the `tr-feature-map-update` skill to move the entry to `done`:

   ```sh
   uv run pytest
   uv run <app>-verify features check
   uv run <app>-verify up && uv run <app>-verify run <id>
   uv run <app>-verify run all
   ```

   All four must pass before the move. If any fails, the entry stays `in_progress` until it's fixed.
7. Break the rule once and watch `run <id>` report it. Remove the guard, run `up` so the API
   restarts on the broken code, run `run <id>`, and confirm the check fails with exit 1. Then
   restore the file byte for byte and confirm exit 0. A scenario you've never seen fail proves
   nothing.
8. Commit the feature, its scenario, its skill section and its `features.yml` entry together.

## Checklist

- [ ] The `features.yml` entry exists, `done`, with correct endpoints and task
- [ ] A scenario registered under the same id checks the feature's rule over HTTP
- [ ] The project skill has a `### <id>` section with run, checks, reproduce and failure meaning
- [ ] `pytest`, `features check`, `run <id>` and `run all` pass
- [ ] Breaking the rule turned `run <id>` red with exit 1
