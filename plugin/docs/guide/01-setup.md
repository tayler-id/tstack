# Set up tstack

In this page you install tstack, pick which models it uses, set up one repository, and run your first task.

## Install it

From the tstack package:

```sh
node install.mjs
tstack doctor --live
```

The install copies the plugin to `~/.claude/skills/tstack` and backs up every file it changes. `doctor` lists what works and what is missing. `--live` asks Codex one small question, so you know the reviewer answers.

When Codex is on the machine, the same install adds tstack to it. When Codex starts and says `Hooks need review`, choose `Trust all and continue`.

tstack turns itself on as each session starts, in both tools. You say what you want, and the agent follows `tayler-mode` without being told. The commands below are for when you want one skill in particular. To add it to Codex alone, from GitHub:

```sh
codex plugin marketplace add tayler-id/tstack
codex plugin add tstack@tstack
```

Claude Code puts the plugin's name in front of its commands, so each command in this guide is typed with `tstack:`, such as `/tstack:tayler-mode`. The [Claude Code adapter](../harness/claude-code.md) maps the Cursor names some skills still use, and the [Codex adapter](../harness/codex.md) does the same there.

## Pick your models

The install writes `~/.claude/rules/tstack-models.md`, which gives each role a model. Change a line to change a role. To answer questions in place of editing it, run:

```text
/tstack:setup-tstack
```

A role with no line uses the skill's default. `inherit-parent` runs the role on the model of your chat. `codex` as a panel seat runs that seat on this machine's Codex, so the panel holds a second company's model. The rule applies to new chats.

## Set up a repository

In the project, ask for it once:

```text
/tstack:local-verify set this repository up and build a check for its main feature.
```

The [local-verify skill](../../skills/local-verify/SKILL.md) finds the project's own checks, writes them to a folder git ignores, and builds the first feature check. Say yes to this. An agent that can check its own work keeps going until the check passes. An agent that can't hands every result back to you.

Your company's pipeline doesn't change. tstack runs before it, on your machine.

## Keep the cost in check

tstack spends extra tokens on subagents and review panels. To spend fewer:

- Set a role to `inherit-parent`, or to a smaller model.
- Shorten a panel list. Each entry runs one agent.
- For a small, obvious edit, say "skip tstack" and the agent makes the edit directly.

## Run your first task

Pick something real but small, and describe it the way you'd describe it to a colleague:

```text
/tstack:tayler-mode add a --json flag to this command. text output stays byte-identical. verify both.
```

Watch the todo list. Its first items are the matched playbook's steps, the Feature playbook for this prompt. The task ends with a verified commit on a local branch, and nothing is pushed until you say so.

Next: [Route work through `/tayler-mode`](./02-tayler-mode.md).
