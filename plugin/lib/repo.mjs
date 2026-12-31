import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Stop, out, readJson, writeJson } from './sh.mjs'

export const git = (cwd, ...args) => {
  const r = out('git', ['-C', cwd, ...args])
  if (r.missing) throw new Stop('git is not installed.')
  if (!r.ok) throw new Stop(`git ${args[0]} failed: ${r.err.trim() || `exit ${r.status}`}`)
  return r.text
}
const tryGit = (cwd, ...args) => { const r = out('git', ['-C', cwd, ...args]); return r.ok ? r.text.trim() : null }

export const DEFAULTS = {
  version: 1, base: null, setup: null, link: null, gates: [],
  tests: { globs: ['**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}', '**/test_*.py', '**/*_test.py', '**/*_test.go'], run: null },
  reviewer: { tool: 'auto', model: null, effort: null, minutes: 25, maxRounds: 3 },
  judge: { tool: 'auto', model: null, effort: null, minutes: 25 },
  sizeNote: 1200, unmapped: 'block', requireSeenFailing: true, enforceOnStop: true, guard: true,
}

/** The repository a command runs in. Settings and results live in .tstack/ of the main worktree, which git never tracks. */
export function open(cwd = process.cwd()) {
  const top = tryGit(cwd, 'rev-parse', '--show-toplevel')
  if (!top) throw new Stop('This folder is not in a git repository. Run tstack inside the project you are working on.')
  const main = /^worktree (.*)$/m.exec(git(cwd, 'worktree', 'list', '--porcelain'))?.[1] ?? top
  const home = existsSync(join(main, '.git')) ? main : top
  const dir = join(home, '.tstack')
  return { top: realpathSync(top), home, dir, config: join(dir, 'config.json'), features: join(dir, 'features.json') }
}

export function settings(repo) {
  const saved = readJson(repo.config, null)
  if (!saved) throw new Stop('This repository is not set up yet. Run: tstack init')
  const c = { ...DEFAULTS, ...saved }
  for (const k of ['tests', 'reviewer', 'judge']) c[k] = { ...DEFAULTS[k], ...saved[k] }
  return c
}
export const features = (repo) => readJson(repo.features, { features: [] }).features
export const saveFeatures = (repo, list) => writeJson(repo.features, { features: list })

export function findBase(cwd) {
  const head = tryGit(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')
  return [head, 'origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop'].find((b) => b && tryGit(cwd, 'rev-parse', '--verify', '--quiet', `${b}^{commit}`)) ?? null
}

/** Keeps our files out of the company's repository through git's own local exclude file, so no tracked file changes. */
export function hide(repo) {
  const path = join(repo.top, tryGit(repo.top, 'rev-parse', '--git-path', 'info/exclude') ?? '.git/info/exclude')
  const file = existsSync(dirname(path)) ? path : tryGit(repo.top, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude')
  mkdirSync(dirname(file), { recursive: true })
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const add = ['/.tstack/', '/.claude/skills/verify-*/', '/.claude/skills/*-verify/'].filter((l) => !text.split('\n').includes(l))
  if (add.length) appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`)
  return add
}

/** The change being judged: the commit you are on against where it left the base. */
export function change(repo, config, baseOption) {
  const name = baseOption ?? config.base ?? findBase(repo.top)
  if (!name || !tryGit(repo.top, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`)) throw new Stop(`The base branch ${name ?? ''} is not here. Fetch it, or set "base" in .tstack/config.json.`)
  const dirty = git(repo.top, 'status', '--porcelain', '--untracked-files=no').trim()
  if (dirty) throw new Stop(`Commit your changes first. tstack judges a commit, and these files are not committed:\n${dirty}`)
  const head = git(repo.top, 'rev-parse', 'HEAD').trim()
  const base = tryGit(repo.top, 'merge-base', name, 'HEAD')
  if (!base) throw new Stop(`${name} and this branch share no history.`)
  if (base === head) throw new Stop(`Nothing to judge: this branch has no commits beyond ${name}. Commit your work on a branch of its own first.`)
  const parts = git(repo.top, 'diff', '--name-status', '-z', '--no-renames', base, head).split('\0').filter(Boolean)
  const files = []
  for (let i = 0; i < parts.length; i += 2) files.push({ status: parts[i][0], path: parts[i + 1] })
  const patch = git(repo.top, 'diff', '--no-ext-diff', '--no-color', base, head)
  const history = git(repo.top, 'log', '--reverse', '-p', '--no-ext-diff', '--no-color', '--no-renames', '--format=commit %h', `${base}..${head}`)
  const messages = git(repo.top, 'log', '--reverse', '--format=%s%n%n%b', `${base}..${head}`)
  const untracked = git(repo.top, 'ls-files', '--others', '--exclude-standard').trim().split('\n').filter(Boolean)
  return {
    name, base, head, files, patch, history, messages, untracked,
    branch: tryGit(repo.top, 'symbolic-ref', '--short', 'HEAD') ?? head,
    print: createHash('sha256').update(patch).digest('hex'),
    tree: git(repo.top, 'rev-parse', 'HEAD^{tree}').trim(),
  }
}

/** Each line the change adds, with its file and line number. */
export function added(patch) {
  const lines = []; let file = null; let n = 0; let inHunk = false
  for (const l of patch.split('\n')) {
    if (l.startsWith('diff --git ')) { file = null; inHunk = false; continue }
    if (!inHunk && l.startsWith('+++ ')) { file = l.startsWith('+++ b/') ? l.slice(6) : l.startsWith('+++ "b/') ? l.slice(7, -1) : null; continue }
    const at = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l)
    if (at) { n = Number(at[1]); inHunk = true; continue }
    if (!inHunk || !file) continue
    if (l.startsWith('+')) { lines.push({ file, line: n, text: l.slice(1) }); n++ } else if (!l.startsWith('-') && !l.startsWith('\\')) n++
  }
  return lines
}

const WORK = join(homedir(), '.tstack', 'work')
const linkable = (top) => {
  const found = []
  const look = (dir, depth) => {
    for (const e of readdirSync(join(top, dir), { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === '.git' || e.name === '.tstack') continue
      const path = join(dir, e.name)
      if (['node_modules', '.venv', 'venv', 'vendor'].includes(e.name)) { if (tryGit(top, 'check-ignore', '-q', path) !== null) found.push(path) } else if (depth > 0 && !e.name.startsWith('.')) look(path, depth - 1)
    }
  }
  look('', 2); return found
}

/** A throwaway checkout of one commit, with the installed packages linked in. The caller removes it with .remove(). */
export function copyOf(repo, commit, config) {
  mkdirSync(WORK, { recursive: true })
  const dir = join(mkdtempSync(join(realpathSync(WORK), `${basename(repo.home)}-`)), 'repo')
  git(repo.top, 'worktree', 'add', '--detach', '--quiet', dir, commit)
  if (!config.setup) for (const l of config.link ?? linkable(repo.top)) {
    if (!existsSync(join(repo.top, l)) || existsSync(join(dir, l))) continue
    mkdirSync(dirname(join(dir, l)), { recursive: true }); symlinkSync(join(repo.top, l), join(dir, l), 'dir')
  }
  return { dir, remove() { out('git', ['-C', repo.top, 'worktree', 'remove', '--force', dir]); rmSync(dirname(dir), { recursive: true, force: true }) } }
}
/** Removes copies a killed run left behind. Only folders under ~/.tstack/work that belong to this repository. */
export function sweep(repo) {
  let n = 0
  for (const line of git(repo.top, 'worktree', 'list', '--porcelain').split('\n')) {
    const path = line.startsWith('worktree ') ? line.slice(9) : ''
    if (existsSync(WORK) && path.startsWith(realpathSync(WORK) + '/')) { out('git', ['-C', repo.top, 'worktree', 'remove', '--force', path]); rmSync(dirname(path), { recursive: true, force: true }); n++ }
  }
  git(repo.top, 'worktree', 'prune'); return n
}
