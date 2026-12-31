### Opening a PR

Invoked at the end of every other playbook. On this install it ends at a verified local branch. It pushes and opens a PR only when the user asked for that in this chat.

1. Work from a git worktree or a branch off the base, named the way the company names branches. Keep unrelated work out of it. Make small commits that each pass.
2. Run **deslop** over the diff before the last commit.
3. Run `tstack run` per the **local-verify** skill until it says PASS for the commit you are on.
4. Write the PR text to `.tstack/pr.md`. Use the repository's own PR template when it has one. Otherwise the title is `type(scope): subject`, naming a real symbol when one carries the change, and the body is a one-minute briefing under 40 lines with these `##` headings in order, dropping empty ones: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs` (only rejected alternatives a reviewer would otherwise ask about), `## Blast Radius`, `## Verification`. Verification says what `tstack run` proved and what it didn't.
5. Stop and report the branch, the commit, the PASS line and the path of the text. The company's pipeline takes it from there.

When the user asks for the push or the PR, follow the company's process: its remote, its template, its reviewers and its draft rule. Push the branch by name, never the base. Don't merge it, approve it or turn on auto-merge.
