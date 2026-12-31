import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { change, git, open, settings } from './repo.mjs'
import { readJson, writeJson } from './sh.mjs'

const input = () => JSON.parse(readFileSync(0, 'utf8'))
const passed = (repo, c) => readJson(join(repo.dir, 'passes.json'), {})[`${c.tree} ${c.base}`]

/** As a turn ends: when this session committed work that tstack has not passed, asks for it once per commit. */
export function onStop() {
  const event = input(); if (event.stop_hook_active) return
  const repo = open(event.cwd); const config = settings(repo); if (!config.enforceOnStop) return
  const c = change(repo, config); if (passed(repo, c)) return
  // Only for commits made since the session began, so opening an old branch to ask a question costs nothing.
  const began = event.transcript_path ? statSync(event.transcript_path).birthtimeMs : 0
  if (Number(git(repo.top, 'log', '-1', '--format=%ct').trim()) * 1000 < began) return
  const path = join(repo.dir, 'asked.json'); const asked = readJson(path, {}); const key = `${event.session_id} ${c.head}`
  if (asked[key]) return
  writeJson(path, { ...Object.fromEntries(Object.entries(asked).slice(-50)), [key]: new Date().toISOString() })
  console.log(JSON.stringify({ decision: 'block', reason: `tstack has not passed commit ${c.head.slice(0, 9)} on ${c.branch}. Run "tstack run", fix what it finds, and run it again until it says PASS. If the work isn't ready to judge, or the user asked you to stop here, say so in one line and end.` }))
}

/** Before a Bash call: refuses a merge, and a push to the base branch. Both belong to the company's own pipeline. */
export function onBash() {
  const event = input(); const command = event.tool_input?.command ?? ''
  if (!/\bgh\b|\bgit\b/.test(command)) return
  const repo = open(event.cwd); const config = settings(repo); if (!config.guard) return
  const base = (config.base ?? 'origin/main').replace(/^origin\//, '')
  // Quoted text and heredocs are what a command says, not what it does.
  const bare = command.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g, '').replace(/'[^']*'|"[^"]*"/g, (q) => /\s/.test(q) ? '""' : q.slice(1, -1))
  const deny = (why) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }))
  for (const part of bare.split(/&&|\|\||[;|\n]/)) {
    if (/\bgh\s+pr\s+merge\b/.test(part)) return deny('tstack: the company\'s pipeline merges pull requests, not this session. If the user wants this one merged, they run it themselves.')
    const push = /\bgit\b(?:\s+-[cC]\s+\S+)*\s+push\b(.*)$/.exec(part)?.[1]
    if (push === undefined) continue
    const words = push.trim().split(/\s+/).filter((w) => w && !w.startsWith('-')); const target = words[1]?.split(':').at(-1)
    const on = git(repo.top, 'branch', '--show-current').trim()
    if (target ? target.replace(/^\+|^refs\/heads\//g, '') === base : on === base) return deny(`tstack: this pushes to ${base}. Push a branch of its own, and only when the user asked for a push.`)
  }
}
