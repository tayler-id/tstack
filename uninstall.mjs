#!/usr/bin/env node
// Removes what install.mjs wrote: files nobody edited since, the marked sections, and the settings it added.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const STATE = join(homedir(), '.tstack'); const MANIFEST = join(STATE, 'manifest.json')
if (!existsSync(MANIFEST)) { console.error('tstack is not installed here: no ~/.tstack/manifest.json.'); process.exit(2) }
const m = JSON.parse(readFileSync(MANIFEST, 'utf8')); let removed = 0; const kept = []
const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
if (m.codex) for (const a of [['remove', 'tstack@tstack'], ['marketplace', 'remove', 'tstack']]) spawnSync('codex', ['plugin', ...a], { timeout: 60_000, stdio: 'ignore' })
for (const [f, sum] of Object.entries(m.files)) {
  if (!existsSync(f)) continue
  if (hash(f) !== sum) { kept.push(f); continue }
  rmSync(f); removed++
  for (let d = dirname(f); [m.claude, STATE].some((top) => d.startsWith(top + '/')) && readdirSync(d).length === 0; d = dirname(d)) rmdirSync(d)
}
for (const path of m.blocks) {
  if (!existsSync(path)) continue
  const text = readFileSync(path, 'utf8'); const next = text.replace(/\n?<!-- tstack:start -->[\s\S]*?<!-- tstack:end -->\n?/, '')
  if (next.trim()) writeFileSync(path, next); else rmSync(path)
}
const path = join(m.claude, 'settings.json')
if (existsSync(path)) {
  let s; try { s = JSON.parse(readFileSync(path, 'utf8')) } catch { kept.push(path) }
  if (s) {
    for (const { keys, value } of m.settings) {
      const parent = keys.slice(0, -1).reduce((o, k) => o?.[k], s); const last = keys.at(-1)
      if (parent && JSON.stringify(parent[last]) === JSON.stringify(value)) delete parent[last]
      if (keys.length > 1 && s[keys[0]] && Object.keys(s[keys[0]]).length === 0) delete s[keys[0]]
    }
    if (Object.keys(s).length) writeFileSync(path, JSON.stringify(s, null, 2) + '\n'); else rmSync(path)
  }
}
rmSync(MANIFEST)
console.log(`Removed ${removed} files, the tstack sections and the settings it added.${kept.length ? `\nKept, because you edited them:\n${kept.map((k) => `  ${k}`).join('\n')}` : ''}\nBackups stay in ${join(STATE, 'backup')}. Each repository keeps its .tstack folder, which you can delete.`)
