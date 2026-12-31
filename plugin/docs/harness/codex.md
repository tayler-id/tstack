# tstack in Codex

tstack skills use another editor's tool names. In Codex, read this file once per session, then map each name with the tables below. `<tstack>` means the folder that holds `skills/` and `docs/`, two folders above the `SKILL.md` you are reading. The tool names here come from Codex 0.180. If your session offers other names, use the closest one it has. If a field has no match, drop it and say so.

## Tools

| In a skill | In Codex |
| --- | --- |
| Run another tstack skill (`/name` or "the **name** skill") | Read `<tstack>/skills/<name>/SKILL.md` in full and follow it. When you tell the user to run it, write `$tstack:<name>`. |
| Read, search or list files | A shell command, such as `cat`, `rg` or `ls` |
| Edit a file | `apply_patch` |
| Open a todolist, or copy steps into it | Your plan tool if the session has one. Otherwise keep the list in your reply and update it at each phase. |
| `AskQuestion` | `request_user_input_async` if the session has it, or plain text. With `codex exec` nobody can answer, so choose, and say what you chose. |
| `Task` | `spawn_agent` |
| Wait for an agent, or send it more | `wait_agent`, `followup_task` |
| `/loop` | Codex has none. Repeat the step yourself until its end condition holds. |

## Subagents

| In a skill | In Codex |
| --- | --- |
| `tayler-agent` | An agent whose brief starts: read `<tstack>/skills/tayler-mode/SKILL.md` in full first. |
| `comment-sicko` | An agent whose brief starts: read `<tstack>/agents/comment-sicko.md` in full first. |
| `generalPurpose` | An agent with a plain brief |
| `readonly: true` | Say "do not edit files" in the brief, and check `git status` afterward. |
| `environment: "cloud"` | A git worktree on this machine, named in the brief |
| `run_in_background: true` | Omit it. Agents run beside you. |
| A panel or a swarm | One `spawn_agent` call for each entry. Stay under the session's limit and queue the rest. |

Write each brief so it stands alone, with file paths in place of pasted text, and pass `fork_turns: "none"` when you set a model. If the session has no `spawn_agent`, do each brief yourself, one after another, and say that no second agent looked.

## Models

- `~/.codex/tstack-models.md` holds the model for each role when it exists. Read it before you spawn an agent. With no file, every role runs on the session's model.
- **setup-tstack** writes that file, with the same role names, and takes its choices from `list_agent_models`. Never write a model that tool doesn't list.
- A `claude-*` model, or a panel seat meant for another company's model: write the full brief to a file and run `tstack ask --reviewer claude <file>`. It is read-only and prints the answer. When Claude Code isn't there, leave the seat out and say the panel holds one company's models.

## The tstack command

Run `tstack` as the **local-verify** skill says. If the shell can't find it, run `node <tstack>/bin/tstack.mjs` in its place. End each commit message with `Co-Authored-By: Codex <noreply@openai.com>`. That line makes Claude the reviewer, so you don't judge your own work. When Claude Code isn't on the machine, run `tstack run --reviewer codex` and say in your report that Codex reviewed its own change.

`tstack run` can take several minutes, and its review needs the network. If the sandbox blocks it, ask the user to approve the command. Don't turn the review off to get past it.

## Files

| In a skill | In Codex |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.agents/skills/`, `~/.agents/skills/` |
| An always-applied rule in `.cursor/rules/` | `AGENTS.md` in the repository, or `~/.codex/AGENTS.md` for every repository |
| Transcripts in `~/.cursor/projects/` | `~/.codex/sessions/`, newest folder last |

A project's own verifier goes in `.claude/skills/verify-<app>/` even when Codex builds it, since `tstack init` hides that folder from git and both tools run its checks through `tstack`.

When a step needs an editor feature Codex lacks, write one line, `Skipped in Codex: <step>. <reason>.`, and go on.
