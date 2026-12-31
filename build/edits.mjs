// Hand edits, made after the rename. Each `old` must be in its file exactly once (or `all: true`), so an upstream
// release that rewrites one of these lines stops the build here instead of shipping half an edit.
export const VERSION = '1.3.0'

// One line that many skills share. `skills` is how many hold it, so a release that rewords it stops the build.
export const SHARED = [{
  old: 'In Claude Code, read [the Claude Code adapter](../../docs/harness/claude-code.md) once per session before you follow this skill. It maps the Cursor names in tstack skills to Claude Code.',
  now: 'Once per session, before you follow this skill, read the adapter for the tool you run in. It maps the tool names in tstack skills. In Claude Code that is [claude-code.md](../../docs/harness/claude-code.md), and in Codex it is [codex.md](../../docs/harness/codex.md).',
  skills: 23,
}]

// The pictures carry the old brand, and overlay/ has its own README, manifests, setup and shipping pages.
export const REMOVED = [
  /^docs\/guide\/images\//, /^README\.md$/, /^plugin\.json$/, /^\.claude-plugin\/plugin\.json$/,
  /^docs\/guide\/01-setup\.md$/, /^skills\/tayler-mode\/playbooks\/opening-a-pr\.md$/, /^skills\/tayler-mode\/worker\.md$/,
]

const picture = (file, alt) => ({ file, old: alt, now: '' })
const mode = 'skills/tayler-mode/SKILL.md'
const help = 'skills/tayler-help/SKILL.md'
const adapter = 'docs/harness/claude-code.md'
const ONLY_WHEN_ASKED = (what) => `**Off by default on this install.** ${what} Run this playbook only when the user asked for it in this chat, in words, for this repository. The company's own pipeline decides what merges, so never merge, approve or arm auto-merge. Without that ask, run \`tstack run\` and stop at a verified local branch.\n\n`

export const EDITS = [
  picture('docs/guide/02-tayler-mode.md', '![A dispatcher pulls a switch lever to route robots on rail handcars toward lit gates, under a /tayler-mode departure board listing BUG FIX, FEATURE, and INVESTIGATION.](./images/router.jpg)\n\n'),
  picture('docs/guide/03-understand.md', '![A detective studies a machine blueprint with a magnifying glass while robots fetch case files; the evidence board behind her links clues under /how and /why.](./images/understanding.jpg)\n\n'),
  picture('docs/guide/04-design.md', '![Three robots draft competing bridge models at their own tables under /architect, /arena, and /interrogate panels, while a judge robot with a clipboard inspects skeptically.](./images/design.jpg)\n\n'),
  picture('docs/guide/06-verify-and-ship.md', '![A prototype plane flies a real test course while she times it with a stopwatch and robots film and checklist the run; the terminal reads verify: pass, evidence: captured.](./images/verification.jpg)\n\n'),
  picture('docs/guide/07-overnight.md', '![She waves goodnight from the door while robots keep the factory running, one updating a DECISION LOG wall board under a BUILD LOOP ACTIVE sign.](./images/overnight.jpg)\n\n'),
  picture('docs/guide/10-recipes-and-pitfalls.md', '![She tastes a finished dish while robots cook from a recipe box, with pinned cards reading /how, /tdd, and /loop above the counter.](./images/recipes.jpg)\n\n'),

  // The three team-kit skills ship inside tstack.
  { file: mode, old: '`/deslop` from the `cursor-team-kit` plugin.', now: '**deslop**.' },
  { file: mode, old: '`control-ui` or `control-cli` from `cursor-team-kit`.', now: '**control-ui** or **control-cli**.' },
  { file: 'docs/guide/05-build-and-clean.md', old: "`/deslop` ships in the `cursor-team-kit` plugin, not in tstack. If you don't have it, ask for the same outcome in plain words: remove narrating comments, unsupported guards, dead compatibility paths, and unrelated edits.", now: '[`/deslop`](../../skills/deslop/SKILL.md) removes narrating comments, unsupported guards, dead compatibility paths, and unrelated edits.' },
  { file: 'skills/tayler-mode/playbooks/shipping.md', old: '(such as `control-ui` or `control-cli` from `cursor-team-kit`)', now: '(**control-ui** or **control-cli**)' },
  { file: 'skills/tayler-mode/playbooks/autopilot-full.md', old: '(the `deslop` skill from the `cursor-team-kit` plugin (`/deslop`))', now: '(the **deslop** skill)' },
  { file: 'skills/tayler-mode/playbooks/autopilot-full.md', old: '(such as `control-ui` or `control-cli` from `cursor-team-kit`)', now: '(**control-ui** or **control-cli**)' },
  { file: help, old: '- `/deslop`, `control-cli`, and `control-ui` ship in the `cursor-team-kit` plugin.\n', now: '' },

  // Local only: tstack proves work on this machine and stops there.
  { file: mode, old: '- PR status → the **Babysit** playbook, not Cursor\'s built-in babysit skill. Landing a green stack → the **Shipping** playbook.', now: '- Before you call any code change done → commit it on its branch, then `tstack run` per the **local-verify** skill, until it says PASS for that commit. Report the result it printed, never your own guess.\n- This install is local only. Never push, open or edit a PR, merge, post to chat or a ticket, or change the company\'s CI unless the user asked for that action in this chat. **Babysit**, **Shipping** and the **Autopilot** playbooks need that ask too.' },
  { file: mode, old: '**Just do it.** Use any MCP tool. Reversible work and external actions (team chat, ticket updates, kicking off evals) proceed without asking.', now: '**Just do it.** Reversible work on this machine proceeds without asking: edits, local commits, test runs, worktrees, evals. Reading through any MCP tool does too.' },
  { file: mode, old: '**Always pause** for irreversible writes: force-push to shared branches, deploys, data deletion, customer messages.', now: '**Always pause** for anything that leaves this machine or cannot be undone: a push, a PR, a merge, a deploy, a chat or ticket message, data deletion.' },
  { file: 'skills/tayler-mode/playbooks/shipping.md', old: '### Shipping\n\n', now: '### Shipping\n\n' + ONLY_WHEN_ASKED('It lands pull requests.') },
  { file: 'skills/tayler-mode/playbooks/babysit.md', old: '### Babysit\n\n', now: '### Babysit\n\n' + ONLY_WHEN_ASKED('It pushes fixes and replies on a pull request.') },
  { file: 'skills/tayler-mode/playbooks/autopilot-full.md', old: '### Autopilot-full\n\n', now: '### Autopilot-full\n\n' + ONLY_WHEN_ASKED('It opens and merges pull requests.') },
  { file: 'skills/tayler-mode/playbooks/autopilot-stack.md', old: '### Autopilot-stack\n\n', now: '### Autopilot-stack\n\n' + ONLY_WHEN_ASKED('It opens pull requests.') },

  // The agent file named a Cursor model and looked for itself in Cursor's folders.
  { file: 'agents/tayler-agent.md', old: 'model: claude-opus-5-5-xhigh-fast', now: 'model: inherit' },
  { file: 'agents/tayler-agent.md', old: 'search `~/.cursor/plugins/` for a file whose path ends in `skills/tayler-mode/SKILL.md`. If more than one file matches, use the copy whose `.cursor-plugin/plugin.json` has the highest `version`.', now: 'read `~/.claude/skills/tstack/skills/tayler-mode/SKILL.md`. If it is not there, search `~/.claude/plugins/` for a file whose path ends in `skills/tayler-mode/SKILL.md`, and use the copy whose `plugin.json` has the highest `version`.' },
  { file: adapter, old: "| The `model:` line in `tayler-agent`'s file | It holds a Cursor slug. Pass `model` and `effort` on every `Agent` call that spawns `tstack:tayler-agent`, mapped with the Models table, so that slug never reaches the API. |", now: '| The model of a `tayler-agent` | Its file says `inherit`, so with no `model` it runs on the session\'s model. Pass `model` and `effort` when the role\'s line names them. |' },
  { file: adapter, old: '| A `gemini-*` or other non-Claude slug | Omit `model` so the agent runs on the session model, and say so. |', now: '| `codex` as a role value, a `gemini-*` slug, or any other non-Claude slug | Run that seat on this machine\'s Codex: write the full brief to a file and run `tstack ask <file>`. It is read-only and prints the answer. When Codex is missing or refuses, leave the seat out and say so. |' },
  { file: adapter, old: "| `https://github.com/cursor/plugins/blob/main/tstack/<path>` | `<tstack>/<path>` when that file exists. The plugin ships the skills, `docs/guide/`, and `README.md`. Read the local copy and never fetch it. Give the user the URL when they need a link. |", now: '| A public link to a tstack file | There is none. Give the user the local path, `<tstack>/<path>`. |' },
  { file: adapter, old: '- Defaults. Map each default slug with the rows above: `claude-opus-5-5-xhigh-fast` is `opus xhigh`, `claude-opus-5-5-high-fast` is `opus high`, `claude-fable-5-2-high` is `fable high`, and `gemini-4-neon-xhigh` is `inherit-parent`.', now: '- Defaults. Map each default slug with the rows above: `claude-opus-5-5-xhigh-fast` is `opus xhigh`, `claude-opus-5-5-high-fast` is `opus high`, `claude-fable-5-2-high` is `fable high`, and `gemini-4-neon-xhigh` is `codex`, which has no effort token and passes validation when `tstack doctor` finds Codex signed in.' },
  { file: adapter, old: '| `environment: "cloud"` | `isolation: "worktree"`. Name the branch or commit the worker checks out. |', now: '| `environment: "cloud"` | `isolation: "worktree"`. Name the branch or commit the worker checks out. Work stays on this machine. |' },

  // Pages that pointed at the public copy, Cursor's installer or the automation pack.
  { file: help, old: 'The links here point into the installed plugin, which the user may not be able to open, so give the user the file\'s public copy: `https://github.com/cursor/plugins/blob/main/tstack/` followed by its path.', now: 'The links here point into the installed plugin, `~/.claude/skills/tstack`, so give the user the file\'s full local path.' },
  { file: help, old: '1. Install with `/add-plugin tstack` in chat, or from Customize in the sidebar.', now: '1. Install with `node install.mjs` from the tstack package, then run `tstack doctor`. In a repository, run `tstack init` once.' },
  { file: help, old: 'tstack is built for Cursor, and it also installs in Claude Code with `/plugin marketplace add cursor/plugins`, then `/plugin install tstack@cursor-plugins`. There, each command takes', now: 'tstack runs in Claude Code and Codex. In Codex, type `$tstack:tayler-mode`, and see [the Codex adapter](../../docs/harness/codex.md). In Claude Code, each command takes' },
  { file: help, old: '| Find their way around tstack | `/tayler-help` |', now: '| Prove a change on this machine with gates, a Codex review and the features it touches | [`/local-verify`](../local-verify/SKILL.md) |\n| Clean AI habits out of a diff before commit | [`/deslop`](../deslop/SKILL.md) |\n| Drive a web page or an Electron app | [`/control-ui`](../control-ui/SKILL.md) |\n| Drive a command line or terminal app | [`/control-cli`](../control-cli/SKILL.md) |\n| Find their way around tstack | `/tayler-help` |' },
  { file: 'skills/automate-me/SKILL.md', old: 'Commit and open a PR. Don\'t push to main directly.', now: 'Commit it. Push or open a PR only when the user asks.' },
  { file: 'skills/maintain-verification-skill/SKILL.md', old: '6. **Ship or stop.** For changed: one PR of proven corrections, re-read every changed file first.', now: '6. **Ship or stop.** For changed: one local commit of proven corrections, or the edited files when git ignores them, re-read every changed file first. Open a PR only when the user asks.' },
  { file: 'docs/guide/07-overnight.md', old: 'tstack ships this as a dormant [automation pack](https://github.com/cursor/plugins/blob/main/tstack/automations/benny/README.md) for Slack issue reports. One automation triages each report. The other reproduces confirmed bugs and may prepare a small draft fix. Point an agent at its [`FOR_AGENTS.md`](https://github.com/cursor/plugins/blob/main/tstack/automations/benny/FOR_AGENTS.md) and name the target repository to set it up.\n\n', now: '' },
  { file: 'docs/guide/06-verify-and-ship.md', old: 'Commit it, so every person and every agent on the team drives the app the same way.', now: '`tstack init` keeps it out of git, on this machine. Commit it only when you want the whole team to have it and the team\'s rules allow that.' },
  { file: 'docs/guide/06-verify-and-ship.md', old: '## Open the PR\n', now: '## Prove it on this machine\n\n```text\n/tayler-mode prove this change locally.\n```\n\n`tstack run` judges the commit you are on. It runs the repository\'s own checks, shows that each new test fails without the change, asks Codex to review the diff, then runs the checks of every feature the change touches and asks Codex whether the evidence proves them. It stops at the first stage that fails and says what to fix. The [local-verify skill](../../skills/local-verify/SKILL.md) has the details. The review and the judge send your diff and the checks\' output to the AI company behind the reviewer, and the reviewer can read the rest of the repository. Nothing else leaves the machine.\n\nThe three sections below push or merge, so they run only when you ask for them in the chat.\n\n## Open the PR\n' },
  { file: 'docs/guide/06-verify-and-ship.md', old: 'works from a worktree, rebases the work into small landable commits, cleans the diff, writes a one-minute briefing as the body, and opens the PR ready. Stacked follow-ups beat a growing branch.', now: 'works from a worktree, cleans the diff, runs `tstack run`, and writes a one-minute briefing to a file. It pushes and opens the PR only when you say so, the way your company does it.' },
]
