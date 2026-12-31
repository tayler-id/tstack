# tstack, start here

This is your setup from home, renamed, brought up to the newest version and made to run on one machine with no CI. It holds `/tstack:tayler-mode` with its playbooks, the `tstack` command that proves a change with Codex as the second reviewer, your `tr-` skills, your three review agents, and your writing and UI rules.

## Before you install

1. Ask whether the company lets you use Claude Code and Codex on its code, and through which accounts. `tstack run` sends your diff to Codex, and Codex can read the rest of the repository.
2. Have Node 20 or newer, git, Claude Code and Codex on the machine. Sign in to both with the account the company gave you, not your own.

## Install

Copy `tstack-1.2.0.zip` over, then:

```sh
unzip tstack-1.2.0.zip
cd tstack-1.2.0
node install.mjs --dry-run
node install.mjs
```

The first run only prints what would change. The second does it, and backs up each file it replaces under `~/.tstack/backup`. It needs no network and no admin rights.

Open a new terminal, then:

```sh
tstack doctor --live
```

It lists what works and asks Codex one small question. Fix each line that says `BAD`. Then start Claude Code and type `/tstack:`. You should see `tayler-mode` in the list.

## In Codex

The same install puts tstack in Codex when Codex is on the machine. Restart Codex, then:

1. When Codex starts, it says `Hooks need review` and `3 hooks are new or changed`. Press `2` for `Trust all and continue`, then Enter. Codex skips them until you do. To check later, type `/hooks`: `PreToolUse`, `SessionStart` and `Stop` each show 1 active. The list doesn't name tstack. One hook turns tstack on as a session starts, one asks for `tstack run` after a commit, and one stops a merge or a push to the main branch.
2. Say what you want, the same way as in Claude Code.

When Codex writes the change, Claude reviews it, so neither one judges its own work.

For Codex alone, without this package, run `codex plugin marketplace add tayler-id/tstack` and then `codex plugin add tstack@tstack`. That gives you the skills and hooks. The `tstack` command and your writing rules come only with this install.

## Hand it to the agent there

Open Claude Code in the company's repository and paste this:

```text
Read ~/.claude/skills/tstack/docs/AGENT-GUIDE.md in full and set this repository up the way it says. Change no tracked file, and push nothing. Show me the gates you picked, the first feature check, and the PASS line from a small real change.
```

`AGENT-GUIDE.md` in this folder is the same file, if you want to read it first.

## Every day

```text
fix the login redirect. it should land on the page I came from.
```

tstack starts by itself in every session, so you don't have to name it. When you ask for a change, the agent says tstack is on and gets going. When you only ask a question, it just answers.

The agent picks a playbook, does the work on a local branch, runs `tstack run`, fixes what Codex finds, and stops at PASS. Then you push it through the company's process, or tell the agent to.

| You want | Type |
| --- | --- |
| Any real task | What you want, and how to check it |
| How a part of the code works | `/tstack:how <question>` |
| Why it is that way | `/tstack:why <question>` |
| A design attacked before you build it | `/tstack:interrogate` |
| A checker for an app or service | `/tstack:create-verification-skill` or `/tr-verifier-build` |
| Proof for the commit you are on | `tstack run` in the terminal |
| Help picking | `/tstack:tayler-help <what you want>` |

## What it does to the company's repository

Nothing they can see. `tstack init` writes a `.tstack` folder and hides it with git's own local exclude file, `.git/info/exclude`, which is never committed. It doesn't touch their CI. In a repository you set up, a hook stops the agent from merging a pull request or pushing to the main branch, and another asks once per commit for `tstack run`. Turn them off with `tstack set guard false` and `tstack set enforceOnStop false`.

## What is not in here

- Your keys, sign-ins, memory files and settings. You sign in fresh.
- The tools tied to your own products, servers, home network and phone. They hold your own hosts and accounts, or send work to your other computers.
- `mobbin-search`, `open-margins`, `agent-reach` and `reverse-engineer-anything`. Each one uses your own account or an outside service, so check with the company first.
- The marketplace plugins you use at home. If the company allows them, type these in Claude Code: `/plugin install codex@openai-codex`, `/plugin install modern-web-guidance@googlechrome`, `/plugin install vercel@claude-plugins-official`. tstack doesn't need them.

## Update or remove

A newer package installs over this one with the same command. Your model choices in `~/.claude/rules/tstack-models.md` stay. `node uninstall.mjs` removes what it installed and leaves any file you edited.

## If something goes wrong

| You see | Do |
| --- | --- |
| `tstack: command not found` | Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` and open a new terminal |
| `/tstack:` shows nothing in Claude Code | Quit and reopen it, then run `tstack doctor` |
| Codex isn't signed in | `codex login`, or ask how the company signs in |
| Codex is blocked or missing | `tstack run --reviewer claude`. The review is weaker, since Claude judges Claude's work |
| Review blocked three times | Read the findings yourself. `tstack review --reset` starts the count over |
| The hooks never fire | `tstack doctor` says whether a company policy turns them off. The skills still tell the agent to run the checks |

`LICENSE` files keep the names of the people whose open source work this is built from. Their license requires it, so leave those files in place.
