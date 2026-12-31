---
name: local-verify
description: Proves a code change on this machine with the tstack command, with no CI. It runs the repository's checks, shows each new test failing without the change, has Codex review the diff, and drives every feature the change touches. Use before calling any code change done, when a repository has no .tstack folder yet, when building a verifier or a feature check, or when asked to verify, prove or review work locally.
---

# Local verify

The company runs its own pipeline. This loop runs before it, on this machine, and changes nothing in it. Nothing here pushes, opens a pull request or merges.

If the shell can't find `tstack`, run `node ~/.claude/skills/tstack/bin/tstack.mjs` in its place.

## Set up a repository, once

1. Run `tstack doctor`. Fix each `BAD` line before going on.
2. Run `tstack init` in the repository. It finds the base branch and the check commands and writes them to `.tstack/config.json`. Git's own local exclude file hides `.tstack/`, `.claude/skills/verify-*/` and `.claude/skills/*-verify/`, so no tracked file changes and teammates never see them.
3. Read the repository's README, its contributing guide and its CI files. Make the gates match what the company's pipeline runs: `tstack gate add <name> "<command>"`. Leave out any step that deploys, publishes, pushes or needs a production secret.
4. Run each gate by hand once. A gate that fails on the untouched base is a problem in the setup or in the base. Fix the setup, or tell the user. Never weaken the gate.
5. Set how one test file runs: `tstack set tests.run "<command> {files}"`. When tests need a real install and linked packages aren't enough, also set `tstack set setup "<install command>"`.

## Build the verifier

A gate says the code compiles and its tests pass. A feature check says the app does what a user needs. Build one for each feature you change, starting with the first.

1. For an app with a screen, a command line or an API, follow **create-verification-skill** to make `.claude/skills/verify-<app>/`. For a new backend service, `/tr-verifier-build` sets up a checker that runs over HTTP, and `/tr-verifier-update` grows it. Drive screens with **control-ui** and terminals with **control-cli**.
2. Turn the drive into one command that starts what it needs, drives the feature the way a user does, asserts what the user would see, saves proof and exits nonzero when it is wrong. Save screenshots, responses and rows in the folder named by `$TSTACK_EVIDENCE`. Stop only processes the check started, by their id.
3. Add it to the map:

   ```sh
   tstack feature add --id login --title "Sign in" --paths "src/auth/**,src/pages/login.tsx" \
     --proves "a person signs in with a right password, and a wrong one shows an error" \
     --check "node .claude/skills/verify-app/login.mjs"
   ```

4. Watch it fail. Break the feature in the code, leave the break uncommitted, and run `tstack feature seen-failing login`. Then put the code back and check that `git diff` is empty. `tstack run` refuses a check nobody has seen fail.

These files stay on this machine. When the user wants the team to have them, they decide where they go in the repository.

## Judge a change

1. Commit the work on a branch of its own. tstack judges the commit you are on, never uncommitted edits.
2. Run `tstack run` with a 10-minute timeout, or in the background. A review can take several minutes. It runs four stages and stops at the first that fails:

   | Stage | Passes when |
   | --- | --- |
   | gates | No secret, conflict marker or focused test is in the diff, and every gate command exits 0 |
   | prove | Each new test fails on the base and passes on your commit |
   | review | Codex read the diff and found nothing blocking. Claude reviews when a commit names Codex as an author |
   | verify | Every feature the change touches has a check that passed, and the judge says its evidence proves the feature |

3. Fix what it names, commit, and run it again. A stage that already passed on the same diff isn't asked twice.
4. When it says PASS, report the commit, what each stage found, and the path of the report. Say what the checks don't cover.

Exit code 1 is a failed stage. Exit code 2 means something needs setting up, and nothing was judged. Exit code 3 means stop and ask the user, as when review has blocked three rounds or something looks like a real person's data.

## Rules

- Never call work verified without a PASS for that commit. Paste the line it printed.
- Never get past a stage by loosening it: no removed gate, no wider `unmapped` or `requireSeenFailing` setting, no deleted assertion, no `--reset`. Those are the user's calls.
- A finding you think is wrong goes to the user with your reason. Don't dismiss one about security, sign-in, billing, data loss or concurrency.
- Codex and Claude read the diff through whatever accounts this machine is signed in to. If the company limits which AI tools may see its code, tell the user before the first review.
- A second opinion on anything else: write the question to a file and run `tstack ask <file>`.
