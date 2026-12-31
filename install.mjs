#!/usr/bin/env node
// Installs tstack for the person who runs it. Copies files, never links them, backs up each file it changes, and
// records what it wrote in ~/.tstack/manifest.json so uninstall.mjs can take back exactly that.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const FROM = dirname(fileURLToPath(import.meta.url)); const HOME = homedir()
const args = process.argv.slice(2); const dry = args.includes('--dry-run'); const replace = args.includes('--replace')
const unknown = args.filter((a) => !['--dry-run', '--replace', '--plugin-only', '--no-codex'].includes(a))
if (unknown.length) { console.error(`Unknown option ${unknown.join(' ')}.\nUse: node install.mjs [--dry-run] [--replace] [--plugin-only] [--no-codex]\n  --dry-run      say what would change and change nothing\n  --replace      replace a skill, agent or command of yours that has the same name (backed up first)\n  --plugin-only  only the tstack plugin and command, no other skills, rules or CLAUDE.md block\n  --no-codex     leave Codex alone`); process.exit(2) }
if (Number(process.versions.node.split('.')[0]) < 20) { console.error(`tstack needs Node 20 or newer. This is ${process.versions.node}.`); process.exit(2) }
if (process.platform === 'win32') { console.error('On Windows, run this inside WSL.'); process.exit(2) }

const CLAUDE = process.env.CLAUDE_CONFIG_DIR ?? join(HOME, '.claude'); const STATE = join(HOME, '.tstack'); const MANIFEST = join(STATE, 'manifest.json')
const stamp = new Date().toISOString().replace(/[:.]/g, '-'); const BACKUP = join(STATE, 'backup', stamp)
const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])
const old = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : { files: {}, settings: [], blocks: [] }
const now = { version: JSON.parse(readFileSync(join(FROM, 'plugin', 'plugin.json'), 'utf8')).version, installed: new Date().toISOString(), claude: CLAUDE, options: args.filter((a) => ['--plugin-only', '--no-codex'].includes(a)), files: {}, settings: old.settings ?? [], blocks: [] }
const said = []; const say = (l) => { said.push(l); console.log(l) }

// The package must be whole before anything on this machine changes.
const sums = readFileSync(join(FROM, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => [l.slice(0, 64), l.slice(66)])
const damaged = sums.filter(([sum, f]) => !existsSync(join(FROM, f)) || hash(join(FROM, f)) !== sum).map(([, f]) => f)
if (damaged.length) { console.error(`This package is damaged or was edited: ${damaged.slice(0, 5).join(', ')}${damaged.length > 5 ? ` and ${damaged.length - 5} more` : ''}.\nNothing was installed. Unzip a fresh copy.`); process.exit(2) }

const backup = (path) => { if (dry || !existsSync(path)) return; const to = join(BACKUP, relative(HOME, path).replace(/^(\.\.\/)+/, 'outside-home/')); mkdirSync(dirname(to), { recursive: true }); cpSync(path, to, { recursive: true }) }
const ours = (path) => { const files = statSync(path).isDirectory() ? walk(path) : [path]; return files.every((f) => old.files[f] && old.files[f] === hash(f)) }
const mine = (path) => Object.keys(old.files).some((f) => f === path || f.startsWith(path + '/'))

/** Puts one folder or file in place. One of the person's own with the same name stays, unless --replace. */
function place(from, to, { always = false } = {}) {
  const what = relative(HOME, to)
  if (existsSync(to)) {
    const same = walkOr(from).every(([rel, f]) => existsSync(rel ? join(to, rel) : to) && hash(rel ? join(to, rel) : to) === hash(f)) && walkOr(to).length === walkOr(from).length
    if (!same && !mine(to) && !always && !replace) { say(`  kept yours   ~/${what} (a different one of the same name. --replace takes ours)`); return false }
    if (!same && !ours(to)) { backup(to); say(`  backed up    ~/${what}`) }
  }
  if (!dry) {
    const next = `${to}.tstack-new`; rmSync(next, { recursive: true, force: true }); mkdirSync(dirname(to), { recursive: true }); cpSync(from, next, { recursive: true })
    rmSync(to, { recursive: true, force: true }); renameSync(next, to)
    for (const [, f] of walkOr(to)) now.files[f] = hash(f)
  }
  return true
}
const walkOr = (p) => statSync(p).isDirectory() ? walk(p).map((f) => [relative(p, f), f]) : [['', p]]

/** Writes our section between two markers and leaves the rest of the file as it was. */
function block(path, text) {
  const [a, b] = ['<!-- tstack:start -->', '<!-- tstack:end -->']; const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const section = `${a}\n${text.trim()}\n${b}`; const at = before.indexOf(a); const end = before.indexOf(b)
  const after = at >= 0 && end > at ? before.slice(0, at) + section + before.slice(end + b.length) : `${before}${before && !before.endsWith('\n') ? '\n' : ''}${before ? '\n' : ''}${section}\n`
  now.blocks.push(path); if (after === before) return
  backup(path); if (!dry) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, after) }
  say(`  section in   ~/${relative(HOME, path)}`)
}

say(`tstack ${now.version}${dry ? ', dry run, nothing changes' : ''}`)
place(join(FROM, 'plugin'), join(CLAUDE, 'skills', 'tstack'), { always: true }); say(`  plugin       ~/${relative(HOME, join(CLAUDE, 'skills', 'tstack'))}`)

const shim = join(HOME, '.local', 'bin', 'tstack'); const script = `#!/bin/sh\nexec sh "${join(CLAUDE, 'skills', 'tstack', 'bin', 'tstack.sh')}" "$@"\n`
if (existsSync(shim) && !mine(shim) && readFileSync(shim, 'utf8') !== script) { backup(shim); say('  backed up    ~/.local/bin/tstack') }
if (!dry) { mkdirSync(dirname(shim), { recursive: true }); writeFileSync(shim, script); chmodSync(shim, 0o755); now.files[shim] = hash(shim) }
say('  command      ~/.local/bin/tstack')

/** Codex installs plugins from a marketplace folder it goes back to, so ours is a copy that stays in ~/.tstack/codex. */
const CODEX = process.env.CODEX_HOME ?? join(HOME, '.codex'); const SHELF = join(STATE, 'codex')
const codex = (...a) => spawnSync('codex', a, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
if (!args.includes('--no-codex') && codex('--version').status === 0) {
  if (codex('plugin', 'marketplace', '--help').status !== 0) say('  codex        this version has no plugins, so it gets only the section in AGENTS.md')
  else if (dry) say('  codex        the tstack plugin')
  else {
    backup(join(CODEX, 'config.toml')); mkdirSync(CODEX, { recursive: true })
    for (const p of ['plugin', '.agents']) place(join(FROM, p), join(SHELF, p), { always: true })
    codex('plugin', 'remove', 'tstack@tstack'); codex('plugin', 'marketplace', 'remove', 'tstack')
    const shelf = codex('plugin', 'marketplace', 'add', SHELF); const added = shelf.status === 0 ? codex('plugin', 'add', 'tstack@tstack') : shelf
    now.codex = true
    say(added.status === 0 ? '  codex        the tstack plugin' : `  codex        FAILED to add the plugin: ${(added.stderr || added.error?.message || '').trim().split('\n')[0]}\n               Try: codex plugin marketplace add ${SHELF} && codex plugin add tstack@tstack`)
  }
} else if (old.codex) { now.codex = true; for (const [f, sum] of Object.entries(old.files)) if (f.startsWith(SHELF + '/')) now.files[f] = sum }

if (!args.includes('--plugin-only')) {
  for (const kind of ['skills', 'agents', 'commands']) {
    const names = readdirSync(join(FROM, 'home', kind)).filter((n) => !n.startsWith('.')); const done = names.filter((n) => place(join(FROM, 'home', kind, n), join(CLAUDE, kind, n)))
    say(`  ${kind.padEnd(12)} ${done.length} of ${names.length}`)
  }
  const rule = join(CLAUDE, 'rules', 'tstack-models.md')
  if (existsSync(rule)) { if (old.files[rule]) now.files[rule] = old.files[rule]; say('  kept yours   the model choices in rules/tstack-models.md') } else { place(join(FROM, 'home', 'rules', 'tstack-models.md'), rule); say('  models       ~/.claude/rules/tstack-models.md') }
  block(join(CLAUDE, 'CLAUDE.md'), readFileSync(join(FROM, 'home', 'CLAUDE.block.md'), 'utf8'))

  // Settings: only keys the person has not set. A file we can't read as JSON is left alone.
  const path = join(CLAUDE, 'settings.json'); let settings = null
  try { settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {} } catch { say('  skipped      settings.json, which is not plain JSON. START-HERE.md lists the keys to add by hand') }
  if (settings) {
    const set = (keys, value) => { let o = settings; for (const k of keys.slice(0, -1)) o = o[k] ??= {}; const last = keys.at(-1); if (o[last] !== undefined) return; o[last] = value; now.settings.push({ keys, value }) }
    const count = now.settings.length
    set(['env', 'CLAUDE_CODE_ENABLE_TODO_TOOLS'], '1')
    for (const s of ['tr-spec', 'tr-plan', 'tr-slice', 'tr-tdd', 'tr-debug', 'tr-context']) set(['skillOverrides', s], 'user-invocable-only')
    if (spawnSync('jq', ['--version']).status === 0) { place(join(FROM, 'home', 'statusline-command.sh'), join(CLAUDE, 'statusline-command.sh')); set(['statusLine'], { type: 'command', command: `bash "${join(CLAUDE, 'statusline-command.sh')}"` }) }
    if (now.settings.length > count) { backup(path); if (!dry) { mkdirSync(CLAUDE, { recursive: true }); writeFileSync(path, JSON.stringify(settings, null, 2) + '\n') }; say(`  settings     ${now.settings.length - count} keys that were not set`) }
  }
  if (!args.includes('--no-codex') && codex('--version').status === 0) block(join(CODEX, 'AGENTS.md'), readFileSync(join(FROM, 'home', 'CODEX.block.md'), 'utf8'))
}

if (!dry) {
  // A file an older version installed and this one doesn't have goes, but only if nobody edited it.
  for (const [f, sum] of Object.entries(old.files)) if (!now.files[f] && existsSync(f) && !f.endsWith('tstack-models.md')) { if (hash(f) === sum && !args.includes('--plugin-only')) rmSync(f); else now.files[f] = sum }
  mkdirSync(STATE, { recursive: true }); writeFileSync(MANIFEST, JSON.stringify(now, null, 1) + '\n')
}
if (existsSync(BACKUP)) say(`\nThe files it replaced are in ${BACKUP}`)
const onPath = (process.env.PATH ?? '').split(':').includes(join(HOME, '.local', 'bin'))
if (!onPath) say(`\n~/.local/bin is not on your PATH. Add this line to ~/.zshrc (or ~/.bashrc), then open a new terminal:\n  export PATH="$HOME/.local/bin:$PATH"`)
say(dry ? '\nNothing changed.' : '\nInstalled. Next: open a new terminal, run "tstack doctor --live", then quit Claude Code and Codex and open them again. If Codex says "Hooks need review", choose "Trust all and continue".')
