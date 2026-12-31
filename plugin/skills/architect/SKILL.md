---
name: architect
description: "Sketch types, signatures, and module structure before code, then stay in the loop while implementation fills in. Use for /architect, 'architect this', 'design this', or non-trivial work where jumping to code would lock in the wrong shape."
disable-model-invocation: true
---

# Architect

Once per session, before you follow this skill, read the adapter for the tool you run in. It maps the tool names in tstack skills. In Claude Code that is [claude-code.md](../../docs/harness/claude-code.md), and in Codex it is [codex.md](../../docs/harness/codex.md).

Before writing code, trace every system the change touches, then sketch two different shapes for it (types, signatures, module boundaries) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Redesign instead of patching if workarounds repeat.

For a large or contested design, run the **arena** skill instead of sketching alone.
