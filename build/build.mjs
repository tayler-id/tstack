#!/usr/bin/env node
// Builds plugin/ from upstream/ and overlay/. Everything happens in memory. Each file passes its own check
// before anything is written, so one bad file stops the build with plugin/ untouched.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EDITS, REMOVED, VERSION, SHARED } from './edits.mjs'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BINARY = /\.(jpg|jpeg|png|gif|mp4|ico|woff2?)$/i

export const walk = (dir) => readdirSync(dir, { withFileTypes: true })
  .filter((e) => e.name !== '.DS_Store' && e.name !== '__pycache__' && e.name !== 'node_modules')
  .flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])

// Order matters: the longer names go before the shorter ones they contain. "upstack" is a git-stacking word
// that holds "pstack", so the last two rules only match where no letter comes before.
export const RENAMES = [
  [/setup-pstack/g, 'setup-tstack'],
  [/poteto-mode/g, 'tayler-mode'], [/Poteto mode/g, 'Tayler mode'],
  [/poteto-agent/g, 'tayler-agent'], [/Poteto subagent/g, 'Tayler subagent'],
  [/poteto-help/g, 'tayler-help'], [/Poteto help/g, 'Tayler help'],
  [/poteto's/g, "Tayler's"], [/for poteto,/g, 'for Tayler mode,'],
  [/@cursor-skill\/tayler-mode-tools/g, '@tstack/tayler-mode-tools'],
  [/(?<![A-Za-z])pstack/g, 'tstack'], [/(?<![A-Za-z])Pstack/g, 'Tstack'],
]
export const rename = (text) => RENAMES.reduce((t, [from, to]) => t.replace(from, to), text)
export const BRAND = /(?<![A-Za-z])pstack|poteto|potato|lauren|no-?idea-?labs/i

const upstackCount = (t) => (t.match(/[A-Za-z]pstack/gi) ?? []).length

function checkText(path, before, after) {
  const bad = []
  if (path !== 'LICENSE' && BRAND.test(after)) bad.push(`old brand left: ${after.match(BRAND)[0]}`)
  if (before !== null && upstackCount(before) !== upstackCount(after)) bad.push('changed the word "upstack"')
  if (after.includes('\uFFFD')) bad.push('not valid UTF-8')
  if (before !== null && before.length > 0 && after.length === 0) bad.push('came out empty')
  if (path.endsWith('.json')) { try { JSON.parse(after) } catch (e) { if (!/tsconfig/.test(path)) bad.push(`not JSON: ${e.message}`) } }
  if (/(^|\/)SKILL\.md$/.test(path)) {
    const name = after.match(/^---\n[\s\S]*?^name:\s*(\S+)[\s\S]*?^---$/m)?.[1]
    if (name !== path.split('/').at(-2)) bad.push(`skill name ${name} is not its folder's`)
  }
  if (/\.m?js$/.test(path)) {
    const r = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], { input: after.replace(/^#!.*/, ''), encoding: 'utf8' })
    if (r.status !== 0) bad.push(`does not parse: ${r.stderr.split('\n')[4] ?? r.stderr}`)
  }
  return bad.map((b) => `${path}: ${b}`)
}

function checkLinks(files) {
  const bad = []
  for (const [path, f] of files) {
    if (!path.endsWith('.md') || typeof f.data !== 'string') continue
    const text = f.data.replace(/```[\s\S]*?```/g, '')
    for (const [, target] of text.matchAll(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g)) {
      if (/[<>{}]|^\/|^\.{3}|^url$|^path/.test(target)) continue
      const to = posix.normalize(posix.join(posix.dirname(path), target.split('#')[0]))
      if (!files.has(to) && ![...files.keys()].some((k) => k.startsWith(to.replace(/\/$/, '') + '/'))) bad.push(`${path}: link goes nowhere: ${target}`)
    }
  }
  return bad
}

export function build() {
  const lock = JSON.parse(readFileSync(join(ROOT, 'upstream.lock.json'), 'utf8'))
  const problems = []
  const seen = new Set()
  for (const p of walk(join(ROOT, 'upstream'))) {
    const rel = relative(ROOT, p); seen.add(rel)
    if (lock.files[rel] !== createHash('sha256').update(readFileSync(p)).digest('hex')) problems.push(`${rel}: not the file upstream.lock.json pins`)
  }
  for (const rel of Object.keys(lock.files)) if (!seen.has(rel)) problems.push(`${rel}: missing from upstream/`)

  const files = new Map()
  const take = (dir, into, renamed) => {
    for (const p of walk(dir)) {
      const from = relative(dir, p); const mode = statSync(p).mode & 0o777; const raw = readFileSync(p)
      const path = posix.join(into, renamed ? rename(from) : from)
      if (renamed && REMOVED.some((r) => r.test(path))) continue
      if (BINARY.test(p)) { files.set(path, { data: raw, mode }); continue }
      const before = raw.toString('utf8')
      files.set(path, { data: renamed && path !== 'LICENSE' ? rename(before) : before, mode, before: renamed ? before : null })
    }
  }
  take(join(ROOT, 'upstream/plugin'), '', true)
  for (const s of ['deslop', 'control-cli', 'control-ui']) take(join(ROOT, 'upstream/team-kit', s), `skills/${s}`, true)

  for (const { file, old, now, all } of EDITS) {
    const f = files.get(file)
    if (!f) { problems.push(`${file}: an edit names it and it is not there`); continue }
    const n = f.data.split(old).length - 1
    if (n === 0 || (n > 1 && !all)) { problems.push(`${file}: an edit's text is there ${n} times: ${old.slice(0, 70)}`); continue }
    f.data = f.data.split(old).join(now); f.edited = true
  }
  for (const { old, now, skills } of SHARED) {
    const holders = [...files.values()].filter((f) => typeof f.data === 'string' && f.data.includes(old))
    if (holders.length !== skills) problems.push(`a shared line is in ${holders.length} files, not ${skills}: ${old.slice(0, 70)}`)
    for (const f of holders) { f.data = f.data.replace(old, () => now); f.edited = true }
  }
  take(join(ROOT, 'overlay'), '', false)
  // Both upstream projects ask every copy to keep their notice.
  const license = files.get('LICENSE'); const second = readFileSync(join(ROOT, 'upstream/team-kit/LICENSE'), 'utf8')
  license.data = `${String(license.data).trim()}\n\n---\n\nThe skills deslop, control-cli and control-ui:\n\n${second.trim()}\n`; license.before = null
  for (const m of ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) if (files.has(m)) files.get(m).data = files.get(m).data.replace(/"version": "[^"]*"/, `"version": "${VERSION}"`)

  for (const [path, f] of files) if (typeof f.data === 'string') problems.push(...checkText(path, f.edited ? null : f.before ?? null, f.data))
  problems.push(...checkLinks(files))
  return { files, problems }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { files, problems } = build()
  if (problems.length) { console.error(problems.join('\n')); console.error(`\n${problems.length} problem(s). plugin/ was not touched.`); process.exit(1) }
  const out = join(ROOT, 'plugin'); const next = join(ROOT, '.plugin-next')
  rmSync(next, { recursive: true, force: true })
  for (const [path, f] of files) { const to = join(next, path); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, f.data); chmodSync(to, f.mode) }
  rmSync(out, { recursive: true, force: true }); cpSync(next, out, { recursive: true }); rmSync(next, { recursive: true, force: true })
  console.log(`Built plugin/ ${VERSION}: ${files.size} files.`)
}
