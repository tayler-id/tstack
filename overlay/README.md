# tstack

Tayler's agent workflows for Claude Code and Codex. In Codex, type `$tstack:` where these pages say `/tstack:`. You give `/tstack:tayler-mode` a goal and a way to check it. It picks a playbook, runs the other skills as the steps need them, and proves the result on this machine before it calls the work done.

## Start here

- [Set up tstack](./docs/guide/01-setup.md), then read [the guide](./docs/guide/README.md) in order.
- Type `/tstack:tayler-help` with a question when you can't tell which skill fits.

## What is in it

- [`tayler-mode`](./skills/tayler-mode/SKILL.md) is the front door, with 22 playbooks: bug fix, feature, refactoring, investigation, perf issue and more.
- [`local-verify`](./skills/local-verify/SKILL.md) and the `tstack` command run the checks, a Codex review and the feature proof, with no CI.
- [`create-verification-skill`](./skills/create-verification-skill/SKILL.md) and [`maintain-verification-skill`](./skills/maintain-verification-skill/SKILL.md) build and keep the project's own verifier.
- [`how`](./skills/how/SKILL.md), [`why`](./skills/why/SKILL.md), [`architect`](./skills/architect/SKILL.md), [`arena`](./skills/arena/SKILL.md), [`swarm`](./skills/swarm/SKILL.md) and [`interrogate`](./skills/interrogate/SKILL.md) are the ones you will call by name most often. [`tayler-help`](./skills/tayler-help/SKILL.md) lists the rest.
- 24 `principle-*` skills, one rule each, which the playbooks cite.

## Local only

tstack never pushes, opens a pull request, merges or posts anywhere unless you ask for that action in the chat. The playbooks that do those things say so at the top.

## License

MIT. `LICENSE` holds the notice of the work tstack is built from, which that license requires every copy to keep.
