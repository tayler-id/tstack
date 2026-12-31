---
name: tr-feature-map
description: Writes the project's feature map, features.yml, during planning, one entry per feature the user can do, each with the rule it proves, its endpoints and its plan task, all marked planned. Use when tr-plan starts a backend service plan, before any task list or code exists, or when a feature is added to or dropped from the plan.
---

# Write the feature map

The feature map is `features.yml` at the project root. It lists every feature before any code
exists, and the rest of the build works from it:

- `tr-plan` writes one task per feature, in the map's order.
- `tr-verifier-build` builds a verifier that checks the map.
- `tr-verifier-update` moves each entry from `planned` to `in_progress` to `done` as its slice
  is built, and adds its scenario and skill section.
- `tr-review` checks that every `done` feature has all of its pieces.

## Steps

1. From the interview or spec, list what a user can do with the service, one line each:
   "a member borrows a copy", "a member returns a copy". Each line is one feature. Health
   (the service answers and reaches the database) is always the first.
2. For each feature, write the one rule it proves, the hardest thing it must get right, such as
   "a copy is out to one member at a time". A feature with no rule is probably part of another.
3. Write the entries in the order `tr-plan` will build them, with health first and the hardest rule
   next.
4. Give each entry a task number once `tr-plan` has numbered the tasks. Task 1 is setup and
   health, and task 2 is the migration, which needs no entry of its own.
5. Tell the user in the conversation what the map is for: it lists every feature with its rule,
   each entry moves from `planned` to `in_progress` to `done` as it's built, and the verifier CLI
   checks every `done` entry. Show the map and ask whether the features and rules are right
   before writing tasks. Adding or dropping a feature later means editing the map and the plan
   together.

## Shape

```yaml
# Feature map. tr-verifier-update moves each entry planned -> in_progress -> done.
- id: health
  status: planned
  summary: The API answers and can reach Postgres
  rule: GET /health returns 200 only when the database answers
  endpoints: [GET /health]
  task: 1

- id: borrow-copy
  status: planned
  summary: A member borrows a copy that nobody else holds
  rule: A copy is out to only one member at a time
  endpoints: [POST /loans]
  task: 3

- id: return-copy
  status: planned
  summary: A member returns a copy they hold
  rule: Only the member holding a copy can return it, and a second return changes nothing
  endpoints: ["POST /loans/{loan_id}/return"]
  task: 4
```

- `id` is kebab-case, unique, and names what the user does.
- `status` is `planned`, `in_progress` or `done`.
- `endpoints` are written like `GET /health`. Quote any with a `{param}`, because YAML reads an
  unquoted `{` as a mapping.
- `task` is a task number in `docs/plan.md`.

Where the user's or the repository's rules name another place for the plan, use that place
wherever this skill says `docs/plan.md`.

## Checklist

- [ ] Every user action from the interview is one entry, and health is first
- [ ] Every entry has a rule, endpoints and a task number from the plan
- [ ] Every entry starts as `planned`
- [ ] The user has seen the map
