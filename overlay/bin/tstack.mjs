#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ask } from '../lib/ai.mjs'
import { onBash, onStart, onStop } from '../lib/hooks.mjs'
import { mask } from '../lib/private.mjs'
import { change, features, git, open, saveFeatures, settings, sweep } from '../lib/repo.mjs'
import { doctor, init, version } from '../lib/setup.mjs'
import { Stop, readJson, run, tail, writeJson } from '../lib/sh.mjs'
import { gates, prove, review, verify } from '../lib/stages.mjs'
import { update } from '../lib/update.mjs'

const HELP = `tstack ${version()}: proves a change on this machine. It never pushes, opens a pull request or merges.

Once per machine
  tstack doctor [--live]          what is installed and signed in. --live asks Codex one real question
  tstack update [--check]         installs the newest tstack. --check only looks. --fresh installs it again
  tstack version                  which version this is
Once per repository
  tstack init [--base <branch>]   finds the repository's checks and writes .tstack/, which git ignores
  tstack gate add <name> "<cmd>"  adds or replaces a check command. Also: gate list, gate remove <name>
  tstack set <key> <value>        changes a setting, such as: set tests.run "npx vitest run {files}"
For each feature
  tstack feature add --id <id> --title <t> --paths "<globs>" --proves "<what a user sees>" --check "<cmd>" [--check ...]
  tstack feature seen-failing <id>  with the feature broken and uncommitted, runs its checks and records that they fail
  tstack feature list | remove <id>
For each change, on the commit you are on
  tstack run [--fresh]            gates, prove, review, verify, in that order, stopping at the first that fails
  tstack gates | prove | review | verify     one stage
  tstack status [--json]          whether this commit has passed
Also
  tstack ask <file>               sends a written question to Codex, read-only, and prints its answer
  tstack clean                    removes throwaway copies a stopped run left, and all but the last 20 results
Options for run, review and verify: --base <branch>, --reviewer codex|claude. For review: --reset starts the rounds over (a person's call)
Exit codes: 0 passed, 1 a stage failed, 2 something needs setting up, 3 stop and ask the user`

function options(argv) {
  const words = []; const o = { check: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { words.push(a); continue }
    const [name, inline] = a.slice(2).split(/=(.*)/s)
    if (['live', 'fresh', 'reset', 'json', 'help', 'version'].includes(name)) { o[name] = true; continue }
    if (!['base', 'reviewer', 'id', 'title', 'paths', 'proves', 'check', 'minutes'].includes(name)) throw new Stop(`Unknown option --${name}. Run: tstack help`)
    const value = inline ?? argv[++i]
    if (value === undefined) throw new Stop(`--${name} needs a value.`)
    if (name === 'check') o.check.push(value); else o[name] = value
  }
  return { words, o }
}

const STAGES = { gates, prove, review, verify }
const say = (line) => console.log(mask(String(line)))

async function judge(names, o) {
  const repo = open(); const config = settings(repo); const c = change(repo, config, o.base)
  const passesPath = join(repo.dir, 'passes.json'); const key = `${c.tree} ${c.base}`
  const whole = names.length === 4
  if (whole && !o.fresh && readJson(passesPath, {})[key]) { say(`PASS ${c.head.slice(0, 9)} on ${c.branch}. It passed before, and nothing changed since. --fresh runs it again.`); return 0 }
  const into = join(repo.dir, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${c.head.slice(0, 9)}`); mkdirSync(into, { recursive: true })
  say(`${c.branch} at ${c.head.slice(0, 9)}, ${c.files.length} files against ${c.name}`)
  if (c.untracked.length) say(`Note: ${c.untracked.length} new file(s) are not committed, so nothing here judges them: ${c.untracked.slice(0, 5).join(', ')}`)
  const results = []; const notes = []
  const report = () => {
    const md = [`# tstack ${results.every((r) => r.ok) && whole ? 'PASS' : results.every((r) => r.ok) ? 'passed these stages' : 'FAIL'}`, '', `- Commit: ${c.head}`, `- Branch: ${c.branch}`, `- Base: ${c.name} at ${c.base}`, `- When: ${new Date().toISOString()}`, '']
    for (const r of results) md.push(`## ${r.name}: ${r.ok ? r.skipped ? `passed (${r.skipped})` : 'passed' : 'failed'}${r.by ? `, by ${r.by}` : ''}`, '', ...(r.summary ? [r.summary, ''] : []), ...r.problems.map((p) => `- BLOCKING: ${p}`), ...r.notes.map((n) => `- Note: ${n}`), '')
    writeFileSync(join(into, 'report.md'), mask(md.join('\n'))); return join(into, 'report.md')
  }
  for (const name of names) {
    say(`\n${name}`)
    let r
    try { r = await STAGES[name]({ repo, config, change: c, into, say, tool: o.reviewer, reset: o.reset, notes }) } catch (e) { if (results.length) report(); throw e }
    results.push({ name, ...r }); notes.push(...r.notes)
    say(r.ok ? `  passed${r.skipped ? ` (${r.skipped})` : ''}` : `  FAILED\n\n${r.problems.map((p) => `- ${p}`).join('\n\n')}`)
    if (r.ok && name === 'review') for (const n of r.notes) say(`  note: ${n}`)
    if (!r.ok) { say(`\nFAIL at ${name}. Fix these, commit, and run it again. Report: ${report()}`); return 1 }
    if (git(repo.top, 'rev-parse', 'HEAD').trim() !== c.head) throw new Stop('A new commit landed while this ran, so the result covers neither. Run it again.')
  }
  const path = report()
  if (whole) writeJson(passesPath, { ...Object.fromEntries(Object.entries(readJson(passesPath, {})).slice(-100)), [key]: { head: c.head, branch: c.branch, at: new Date().toISOString(), report: path } })
  say(`\n${whole ? 'PASS' : `${names.join(', ')} passed for`} ${c.head.slice(0, 9)} on ${c.branch}. Report: ${path}`); return 0
}

async function feature(words, o) {
  const repo = open(); settings(repo); const list = features(repo); const [what, id] = words
  if (what === 'list' || !what) { for (const f of list) say(`${f.id}: ${f.title}\n  paths: ${f.paths.join(', ')}\n  proves: ${f.proves}\n${f.checks.map((c) => `  check${f.seenFailing?.[c] ? '' : ' (never seen failing)'}: ${c}`).join('\n')}`); if (!list.length) say('No features yet.'); return 0 }
  if (what === 'add') {
    if (!o.id || !o.title || !o.paths || !o.proves || !o.check.length) throw new Stop('feature add needs --id, --title, --paths, --proves and at least one --check.')
    if (!/^[a-z0-9][a-z0-9-]*$/.test(o.id)) throw new Stop('--id takes lower case letters, digits and hyphens.')
    const old = list.find((f) => f.id === o.id)
    const f = { id: o.id, title: o.title, paths: o.paths.split(/,(?![^{]*\})/).map((p) => p.trim()).filter(Boolean), proves: o.proves, checks: o.check, ...(o.minutes ? { minutes: Number(o.minutes) } : {}), seenFailing: Object.fromEntries(Object.entries(old?.seenFailing ?? {}).filter(([c]) => o.check.includes(c))) }
    saveFeatures(repo, [...list.filter((x) => x.id !== o.id), f]); say(`${old ? 'Replaced' : 'Added'} ${o.id}. Next: break it and run: tstack feature seen-failing ${o.id}`); return 0
  }
  const f = list.find((x) => x.id === id); if (!f) throw new Stop(`No feature is called ${id}.`)
  if (what === 'remove') { saveFeatures(repo, list.filter((x) => x !== f)); say(`Removed ${id}.`); return 0 }
  if (what !== 'seen-failing') throw new Stop('Use feature add, list, remove or seen-failing.')
  const broken = git(repo.top, 'diff', 'HEAD').trim()
  if (!broken) throw new Stop('Nothing is broken. Edit the code so the feature stops working, leave it uncommitted, and run this again.')
  let all = true
  for (const cmd of f.checks) {
    const log = join(repo.dir, 'seen-failing', `${id}.log`); const r = await run(cmd, [], { cwd: repo.top, shell: true, log, minutes: f.minutes ?? 15, env: { TSTACK_EVIDENCE: join(repo.dir, 'seen-failing'), TSTACK_INNER: '1' } })
    if (r.ok || r.timedOut) { all = false; say(`${r.timedOut ? 'Timed out' : 'Still passes'} with the feature broken: ${cmd}\n  It does not guard what you broke. Fix the check.`); continue }
    f.seenFailing = { ...f.seenFailing, [cmd]: { at: new Date().toISOString(), broke: mask(broken.slice(0, 4000)), said: mask(tail(log, 5)) } }; say(`Failed as it should: ${cmd}\n${tail(log, 5).replace(/^/gm, '  ')}`)
  }
  saveFeatures(repo, list); say(all ? '\nRecorded. Now put the code back, and check that git diff is empty.' : ''); return all ? 0 : 1
}

function gate([what, name, command]) {
  const repo = open(); const config = settings(repo); const saved = readJson(repo.config, {})
  if (what === 'add' && name && command) { saved.gates = [...config.gates.filter((g) => g.name !== name), { name, run: command }]; writeJson(repo.config, saved); say(`Added ${name}: ${command}`); return 0 }
  if (what === 'remove' && name) { saved.gates = config.gates.filter((g) => g.name !== name); writeJson(repo.config, saved); say(`Removed ${name}.`); return 0 }
  if (what === 'list') { for (const g of config.gates) say(`${g.name}: ${g.run}`); return 0 }
  throw new Stop('Use: gate add <name> "<command>", gate remove <name> or gate list.')
}

function set([key, value]) {
  const kinds = { base: 'text', setup: 'text', 'tests.run': 'text', 'tests.globs': 'json', link: 'json', 'reviewer.tool': 'text', 'reviewer.model': 'text', 'reviewer.effort': 'text', 'reviewer.minutes': 'json', 'reviewer.maxRounds': 'json', 'judge.tool': 'text', 'judge.model': 'text', 'judge.effort': 'text', 'judge.minutes': 'json', sizeNote: 'json', unmapped: 'text', requireSeenFailing: 'json', enforceOnStop: 'json', guard: 'json' }
  if (!kinds[key] || value === undefined) throw new Stop(`Use: set <key> <value>. Keys: ${Object.keys(kinds).join(', ')}`)
  const repo = open(); settings(repo); const saved = readJson(repo.config, {}); let v = value === 'null' ? null : value
  if (kinds[key] === 'json') { try { v = JSON.parse(value) } catch { throw new Stop(`${key} takes JSON, such as true, 3 or ["a"].`) } }
  const [a, b] = key.split('.'); if (b) saved[a] = { ...saved[a], [b]: v }; else saved[a] = v
  writeJson(repo.config, saved); say(`${key} = ${JSON.stringify(v)}`); return 0
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2)
  if (command === 'hook') { try { if (!process.env.TSTACK_INNER) ({ start: onStart, stop: onStop, bash: onBash })[rest[0]]?.() } catch { /* A hook never gets in a session's way. */ } return 0 }
  if (command === 'update') return update(rest, say)
  const { words, o } = options(rest)
  if (o.help || ['help', '--help', '-h'].includes(command)) { say(HELP); return 0 }
  if (['version', '--version', '-v'].includes(command)) { say(version()); return 0 }
  if (command === 'run') return judge(Object.keys(STAGES), o)
  if (STAGES[command]) return judge([command], o)
  if (command === 'feature') return feature(words, o)
  if (command === 'gate') return gate(words)
  if (command === 'set') return set(words)
  if (command === 'init') {
    const repo = open(); const r = init(repo, o.base)
    if (!r.made) { say(`Already set up: ${repo.config}`); return 0 }
    say(`Set up ${repo.home}\n  base: ${r.config.base ?? 'NOT FOUND. Set it with: tstack set base <branch>'}\n${r.config.gates.map((g) => `  gate ${g.name}: ${g.run}`).join('\n') || '  gates: none found. Add them with: tstack gate add <name> "<command>"'}\n  one test file: ${r.config.tests.run ?? 'NOT FOUND. Set it with: tstack set tests.run "<command> {files}"'}\n  hidden from git on this machine: ${r.hidden.join(' ') || 'already'}\nRun each gate once by hand and correct any that is wrong. Then add a feature and a check that drives it.`); return 0
  }
  if (command === 'status') {
    const repo = open(); const c = change(repo, settings(repo), o.base); const p = readJson(join(repo.dir, 'passes.json'), {})[`${c.tree} ${c.base}`]
    say(o.json ? JSON.stringify({ head: c.head, branch: c.branch, passed: Boolean(p), report: p?.report ?? null }) : p ? `PASS ${c.head.slice(0, 9)} on ${c.branch}, ${p.at}. Report: ${p.report}` : `Not passed: ${c.head.slice(0, 9)} on ${c.branch}. Run: tstack run`); return p ? 0 : 1
  }
  if (command === 'ask') {
    if (!words[0] || !existsSync(words[0])) throw new Stop('Use: tstack ask <file with the question>')
    const into = join(process.env.TMPDIR ?? '/tmp', `tstack-ask-${process.pid}`); mkdirSync(into, { recursive: true })
    say(await ask({ tool: o.reviewer ?? 'codex', minutes: Number(o.minutes ?? 20), prompt: readFileSync(resolve(words[0]), 'utf8'), dir: process.cwd(), into, name: 'ask' }))
    rmSync(into, { recursive: true, force: true }) // A failure keeps it, since its message names the log inside.
    return 0
  }
  if (command === 'clean') {
    const repo = open(); const n = sweep(repo); const runs = join(repo.dir, 'runs'); const old = existsSync(runs) ? readdirSync(runs).sort().slice(0, -20) : []
    for (const r of old) for (const d of [runs, join(repo.dir, 'held')]) rmSync(join(d, r), { recursive: true, force: true })
    say(`Removed ${n} throwaway copies and ${old.length} old results.`); return 0
  }
  if (command === 'doctor') {
    const lines = doctor(); for (const l of lines) say(`${{ ok: 'ok  ', warn: 'warn', bad: 'BAD ' }[l.level]} ${l.name}: ${l.text}`)
    if (o.live) {
      const into = join(process.env.TMPDIR ?? '/tmp', `tstack-live-${process.pid}`); mkdirSync(into, { recursive: true })
      const a = await ask({ tool: o.reviewer ?? 'codex', minutes: 3, prompt: 'Answer with the word ready in the field "word".', schema: { type: 'object', additionalProperties: false, required: ['word'], properties: { word: { type: 'string' } } }, dir: into, into, name: 'live' }); say(`ok   ${o.reviewer ?? 'Codex'} answered: ${a.word}`); rmSync(into, { recursive: true, force: true })
    }
    const bad = lines.filter((l) => l.level === 'bad').length; say(bad ? `\n${bad} thing(s) to fix.` : '\nReady.'); return bad ? 2 : 0
  }
  throw new Stop(`Unknown command ${command}. Run: tstack help`)
}

main().then((code) => { process.exitCode = code }, (e) => { console.error(e instanceof Stop ? mask(`tstack: ${e.message}`) : e); process.exitCode = e instanceof Stop ? e.code : 2 })
