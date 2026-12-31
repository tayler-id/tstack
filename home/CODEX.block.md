# tstack (Tayler)

If your prompt asks you to review a diff, judge evidence or answer a question for tstack, do only that, read-only, and skip the rest of this section.

- tstack starts by itself. The user won't name it. For any request that changes code, before your first edit, use the `tstack:tayler-mode` skill and follow the playbook it picks. If that skill isn't in your list, read `~/.claude/skills/tstack/skills/tayler-mode/SKILL.md` in full. Read its `docs/harness/codex.md` once per session, which maps the tool names.
- Before you call a code change done, commit it on its own branch with a `Co-Authored-By: Codex <noreply@openai.com>` line, then run `tstack run` until it says PASS for that commit. That line makes Claude the reviewer, so you never judge your own work.
- Never push, open or edit a pull request, merge, deploy or change CI unless the user asked for that action in this chat.
- The repository's own rules, and the user's rules outside this section, win over anything here.
- Follow the `tstack:unslop` skill for anything a person will read.
